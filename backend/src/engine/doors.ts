import { round2, type PlacedRoom } from "./types.js";

/**
 * A door opening in a wall. Coordinates follow the engine's system (feet, origin at the plot's
 * front-left corner, y running front -> back), so "up" means toward the back of the plot.
 */
export interface Door {
  id: string;
  kind: "main_entrance" | "interior";
  /** Source room id, or "exterior" for the main entrance. */
  roomA: string;
  /** Target room id; the door swings into this room. */
  roomB: string;
  /** Direction the wall (and so the opening) runs: horizontal = along x, vertical = along y. */
  orientation: "horizontal" | "vertical";
  /** Start of the opening (its lower-x or lower-y end). */
  x: number;
  y: number;
  /** Opening width along the wall. */
  width: number;
  hinge: { x: number; y: number };
  /** Direction the leaf swings, into roomB. */
  swingInward: "up" | "down" | "left" | "right";
}

/** A door the user asked for between two rooms (room ids). */
export interface DoorRequest {
  roomA: string;
  roomB: string;
  widthFt?: number;
}

/** Two rooms (ids) whose connecting door the user asked to remove. */
export interface DoorPair {
  roomA: string;
  roomB: string;
}

/** The user's own door changes, kept with the plan so they survive every rebuild. */
export interface DoorChanges {
  add: DoorRequest[];
  remove: DoorPair[];
}

export interface DoorOptions {
  /**
   * Room id -> id of the room it is attached to (e.g. an attached bathroom -> its bedroom).
   * An attached room is entered from that room whenever the two share enough wall.
   */
  attachedTo?: Readonly<Record<string, string>>;
  /** Extra doors the user asked for. */
  addDoors?: readonly DoorRequest[];
  /** Doors the user asked to remove. Never put back automatically, even when that leaves a room with no way in. */
  removeDoors?: readonly DoorPair[];
}

export interface DoorPlan {
  doors: Door[];
  /** Things the user should know: requested door changes that could not be made, sealed rooms. */
  notes: string[];
}

export const MAIN_DOOR_WIDTH = 3.5;
export const STANDARD_DOOR_WIDTH = 3;
/** Bathrooms, pooja rooms and stores. Also the shortest shared wall that can hold a door. */
export const SMALL_DOOR_WIDTH = 2.5;
/** Two walls closer than this are the same wall. */
const WALL_TOLERANCE = 0.05;
/** Limits for a door width the user asks for. */
const MIN_CUSTOM_WIDTH = 2;
const MAX_CUSTOM_WIDTH = 6;

const typeIs = (room: PlacedRoom, ...parts: string[]): boolean => parts.some((part) => room.type.includes(part));

const isBathroom = (room: PlacedRoom): boolean => typeIs(room, "bath", "toilet", "wash");
/** Rooms that get the narrower door, and that nobody should have to walk through. */
const isSmallRoom = (room: PlacedRoom): boolean => isBathroom(room) || typeIs(room, "pooja", "store");
/** Rooms a circulation space opens onto directly. */
const opensOffHub = (room: PlacedRoom): boolean => typeIs(room, "bed", "kitchen", "pooja", "study", "balcony");
/** Circulation spaces: living, dining, corridors, and any other public room. */
const isHub = (room: PlacedRoom): boolean =>
  typeIs(room, "living", "dining", "corridor", "hall", "lobby", "passage", "foyer", "drawing", "lounge") ||
  (room.zone === "public" && !opensOffHub(room) && !isSmallRoom(room));

/** How private a room is; a door swings into the more private side. */
function privacy(room: PlacedRoom): number {
  if (isSmallRoom(room)) return 3;
  if (isHub(room)) return 0;
  return room.zone === "private" ? 2 : 1;
}

interface Wall {
  orientation: Door["orientation"];
  /** x of a vertical wall, y of a horizontal one. */
  at: number;
  /** Extent of the shared stretch along the wall. */
  from: number;
  to: number;
}

const lengthOf = (wall: Wall): number => wall.to - wall.from;

/** The longest stretch of wall two rooms share, if it can hold a door. */
function sharedWall(a: PlacedRoom, b: PlacedRoom): Wall | null {
  let best: Wall | null = null;
  for (const [first, second] of [[a, b], [b, a]] as const) {
    const candidates: Wall[] = [];
    if (Math.abs(first.x + first.width - second.x) <= WALL_TOLERANCE) {
      candidates.push({
        orientation: "vertical",
        at: second.x,
        from: Math.max(a.y, b.y),
        to: Math.min(a.y + a.height, b.y + b.height),
      });
    }
    if (Math.abs(first.y + first.height - second.y) <= WALL_TOLERANCE) {
      candidates.push({
        orientation: "horizontal",
        at: second.y,
        from: Math.max(a.x, b.x),
        to: Math.min(a.x + a.width, b.x + b.width),
      });
    }
    for (const wall of candidates) {
      if (lengthOf(wall) >= SMALL_DOOR_WIDTH - 1e-9 && (!best || lengthOf(wall) > lengthOf(best))) best = wall;
    }
  }
  return best;
}

/** A door of `width` centred on `wall`, hinged at its lower end and swinging into `into`. */
function makeDoor(base: Pick<Door, "id" | "kind" | "roomA" | "roomB">, wall: Wall, into: PlacedRoom, width: number): Door {
  const start = round2(wall.from + (lengthOf(wall) - width) / 2);
  const at = round2(wall.at);
  if (wall.orientation === "vertical") {
    // The room to the right of a vertical wall starts at the wall.
    const right = Math.abs(into.x - wall.at) <= WALL_TOLERANCE;
    return { ...base, orientation: "vertical", x: at, y: start, width, hinge: { x: at, y: start }, swingInward: right ? "right" : "left" };
  }
  // The room behind ("above") a horizontal wall starts at the wall.
  const up = Math.abs(into.y - wall.at) <= WALL_TOLERANCE;
  return { ...base, orientation: "horizontal", x: start, y: at, width, hinge: { x: start, y: at }, swingInward: up ? "up" : "down" };
}

/**
 * The room the main entrance opens into: the living room on the front boundary, else the first
 * public room there, else the best remaining front room. If nothing touches the front boundary
 * the rooms nearest to it are used instead.
 */
function entranceRoom(rooms: readonly PlacedRoom[]): PlacedRoom | undefined {
  if (rooms.length === 0) return undefined;
  const frontY = Math.min(...rooms.map((room) => room.y));
  const front = rooms.filter((room) => room.y - frontY <= WALL_TOLERANCE);
  return (
    front.find((room) => typeIs(room, "living")) ??
    front.find((room) => room.zone === "public") ??
    // Array.sort is stable, so equally suitable rooms keep the order they were given in.
    [...front].sort((a, b) => privacy(a) - privacy(b))[0]
  );
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Places the doors of a finished layout. Pure and deterministic: the same rooms and options
 * always give the same doors.
 *
 * 1. Main entrance (3.5 ft), centred on the front edge of the living room (or first public room)
 *    on the front boundary, swinging into the house.
 * 2. An attached bathroom opens into the room it is attached to (2.5 ft).
 * 3. Every bedroom, kitchen, pooja room, study and balcony opens off the circulation space
 *    (living, dining, corridor...) it shares the most wall with; neighbouring circulation spaces
 *    open into each other.
 * 4. A kitchen opens onto any utility room or balcony beside it.
 * 5. A room still without a door is connected to the neighbour it shares the most wall with, and
 *    any part of the house that cannot yet be reached from the entrance is joined to the part
 *    that can, so no room is sealed off by the engine itself.
 * 6. Doors the user asked for are added on top of all of the above. Adding a door never removes
 *    or moves another one.
 *
 * A door the user removed is never put back by any of these steps, not even when it was the only
 * way into a room: the room is reached through another wall if one can hold a door, and is
 * otherwise left without a way in, with a note saying so. Only the user adding it again brings
 * it back.
 *
 * Doors are centred on the wall the two rooms share and swing into `roomB`, the smaller or more
 * private room. Walls are matched within 0.05 ft; a shared stretch under 2.5 ft cannot hold a door.
 */
export function planDoors(rooms: readonly PlacedRoom[], plotWidth: number, plotHeight: number, options: DoorOptions = {}): DoorPlan {
  const notes: string[] = [];
  const usable = rooms.filter(
    (room) =>
      [room.x, room.y, room.width, room.height].every(Number.isFinite) &&
      room.width > 0 &&
      room.height > 0 &&
      room.x >= -WALL_TOLERANCE &&
      room.y >= -WALL_TOLERANCE &&
      room.x + room.width <= plotWidth + WALL_TOLERANCE &&
      room.y + room.height <= plotHeight + WALL_TOLERANCE,
  );
  const entrance = entranceRoom(usable);
  if (!entrance) return { doors: [], notes };

  const byId = new Map(usable.map((room) => [room.id, room]));
  const order = new Map(usable.map((room, index) => [room.id, index]));

  // Every pair of rooms that share enough wall for a door.
  const walls = new Map<string, Wall>();
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const wall = sharedWall(usable[i]!, usable[j]!);
      if (wall) walls.set(pairKey(usable[i]!.id, usable[j]!.id), wall);
    }
  }
  const wallBetween = (a: PlacedRoom, b: PlacedRoom): Wall | undefined => walls.get(pairKey(a.id, b.id));

  /** The parent of an attached room, when the two share a wall. */
  const parentOf = (room: PlacedRoom): PlacedRoom | undefined => {
    const parent = byId.get(options.attachedTo?.[room.id] ?? "");
    return parent && wallBetween(parent, room) ? parent : undefined;
  };

  const removed = new Set((options.removeDoors ?? []).map((pair) => pairKey(pair.roomA, pair.roomB)));
  /** Rooms that lost a door they could otherwise have had, each with the rooms on the other side. */
  const closedOff = new Map<string, PlacedRoom[]>();
  for (const pair of options.removeDoors ?? []) {
    const a = byId.get(pair.roomA);
    const b = byId.get(pair.roomB);
    if (!a || !b || !walls.has(pairKey(a.id, b.id))) continue;
    closedOff.set(a.id, [...(closedOff.get(a.id) ?? []), b]);
    closedOff.set(b.id, [...(closedOff.get(b.id) ?? []), a]);
  }
  /** Says so when a door had to be put on another wall to keep a room the user closed off in use. */
  const noteReplacement = (from: PlacedRoom, to: PlacedRoom): void => {
    const lost = closedOff.get(to.id);
    if (lost) notes.push(`${to.label} is now entered from ${from.label}, so it can still be reached without its door to ${lost.map((room) => room.label).join(" and ")}.`);
  };
  const interior = new Map<string, Door>();
  const doorCount = new Map<string, number>([[entrance.id, 1]]);

  /** Puts a door between two rooms unless they already have one, share no wall, or it was removed. */
  const connect = (a: PlacedRoom, b: PlacedRoom, wantedWidth?: number, allowRemoved = false): boolean => {
    const key = pairKey(a.id, b.id);
    const wall = walls.get(key);
    if (!wall || interior.has(key) || (removed.has(key) && !allowRemoved)) return false;

    // The door swings into the attached, smaller or more private of the two rooms.
    const [from, into] = ((): [PlacedRoom, PlacedRoom] => {
      if (parentOf(b)?.id === a.id) return [a, b];
      if (parentOf(a)?.id === b.id) return [b, a];
      if (privacy(a) !== privacy(b)) return privacy(a) < privacy(b) ? [a, b] : [b, a];
      if (a.area !== b.area) return a.area > b.area ? [a, b] : [b, a];
      return order.get(a.id)! < order.get(b.id)! ? [a, b] : [b, a];
    })();

    const usual = isSmallRoom(into) ? SMALL_DOOR_WIDTH : STANDARD_DOOR_WIDTH;
    const width = round2(Math.min(wantedWidth ?? usual, lengthOf(wall)));
    interior.set(key, makeDoor({ id: `door_${from.id}__${into.id}`, kind: "interior", roomA: from.id, roomB: into.id }, wall, into, width));
    for (const room of [a, b]) doorCount.set(room.id, (doorCount.get(room.id) ?? 0) + 1);
    return true;
  };

  /** Neighbours of `room` a door may be put to (a door-sized shared wall, not removed by the user), best first. */
  const neighbours = (room: PlacedRoom): PlacedRoom[] =>
    usable
      .filter((other) => other.id !== room.id && wallBetween(room, other) && !removed.has(pairKey(room.id, other.id)))
      .sort(
        (a, b) =>
          // Not through a bathroom, pooja room or store when there is any other way...
          Number(isSmallRoom(a)) - Number(isSmallRoom(b)) ||
          // ...then the longest shared wall.
          lengthOf(wallBetween(room, b)!) - lengthOf(wallBetween(room, a)!) ||
          order.get(a.id)! - order.get(b.id)!,
      );

  // Attached rooms open into their parent, and nowhere else by rule.
  const attached = new Set<string>();
  for (const room of usable) {
    const parent = parentOf(room);
    if (!parent) continue;
    attached.add(room.id);
    connect(parent, room, isBathroom(room) ? SMALL_DOOR_WIDTH : undefined);
  }

  // Circulation spaces open onto the rooms around them, and into each other.
  const hubs = usable.filter((room) => isHub(room) && !attached.has(room.id));
  for (const room of usable) {
    if (attached.has(room.id) || isHub(room) || !opensOffHub(room)) continue;
    const hub = neighbours(room).find((other) => hubs.includes(other));
    if (hub) connect(hub, room);
  }
  for (const [index, hub] of hubs.entries()) {
    for (const other of hubs.slice(index + 1)) connect(hub, other);
  }

  // Kitchen -> utility / balcony.
  for (const kitchen of usable.filter((room) => typeIs(room, "kitchen"))) {
    for (const other of neighbours(kitchen)) {
      if (!attached.has(other.id) && typeIs(other, "utility", "balcony")) connect(kitchen, other);
    }
  }

  // Any room still without a door: connect it to the neighbour it shares the most wall with.
  for (const room of usable) {
    if ((doorCount.get(room.id) ?? 0) > 0) continue;
    const neighbour = neighbours(room)[0];
    if (neighbour && connect(neighbour, room)) noteReplacement(neighbour, room);
  }

  // Finally make sure every room can actually be reached from the entrance.
  const reachable = (): Set<string> => {
    const seen = new Set([entrance.id]);
    const queue = [entrance.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const door of interior.values()) {
        const next = door.roomA === id ? door.roomB : door.roomB === id ? door.roomA : undefined;
        if (next !== undefined && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return seen;
  };
  // Never through a wall whose door the user removed: that door stays gone.
  for (;;) {
    const seen = reachable();
    // The best doorway from the reachable part of the house into the rest of it: not into an
    // attached room, not through a bathroom, pooja room or store, and on the longest wall.
    let best: { from: PlacedRoom; to: PlacedRoom; cost: number[] } | undefined;
    for (const to of usable) {
      if (seen.has(to.id)) continue;
      for (const from of neighbours(to)) {
        if (!seen.has(from.id) || interior.has(pairKey(from.id, to.id))) continue;
        const cost = [
          Number(attached.has(to.id)),
          Number(isSmallRoom(to)) + Number(isSmallRoom(from)),
          -lengthOf(wallBetween(from, to)!),
          order.get(to.id)!,
          order.get(from.id)!,
        ];
        if (!best || comesBefore(cost, best.cost)) best = { from, to, cost };
      }
    }
    if (!best || !connect(best.from, best.to)) break;

    const { from, to } = best;
    noteReplacement(from, to);
    if (isSmallRoom(to) || isSmallRoom(from)) {
      const passage = isSmallRoom(to) ? to : from;
      notes.push(`The rooms behind ${passage.label} can only be reached by walking through it; no living area or bedroom connects them directly.`);
    }
  }

  // Doors the user asked for. These come last, after every automatic door is in place, so that
  // asking for a door only ever adds one. Placed any earlier, the new door would count as the
  // way into its two rooms and the steps above would no longer give them the door they had: the
  // old door would vanish and the request would look like a replacement. The only door a request
  // can change is the one between the same two rooms, when the user gives it a width.
  for (const request of options.addDoors ?? []) {
    const a = byId.get(request.roomA);
    const b = byId.get(request.roomB);
    if (!a || !b) continue; // one of the rooms is no longer in the plan
    const key = pairKey(a.id, b.id);
    if (!walls.has(key)) {
      notes.push(`A door between ${a.label} and ${b.label} is not possible: they do not share at least ${SMALL_DOOR_WIDTH} ft of wall.`);
      continue;
    }
    const width =
      request.widthFt === undefined ? undefined : Math.min(MAX_CUSTOM_WIDTH, Math.max(MIN_CUSTOM_WIDTH, request.widthFt));
    if (width !== undefined) interior.delete(key); // a requested width replaces the automatic door
    connect(a, b, width, true);
  }

  const seen = reachable();
  for (const room of usable) {
    if (seen.has(room.id)) continue;
    // Cut off by the user's own door removal: say which door would bring it back.
    const wayBack = (closedOff.get(room.id) ?? []).find((other) => seen.has(other.id));
    notes.push(
      wayBack
        ? `${room.label} now has no way in, because its door to ${wayBack.label} was removed and no other wall can hold one. Ask for a door between ${room.label} and ${wayBack.label} to put it back.`
        : `${room.label} cannot be reached: it does not share at least ${SMALL_DOOR_WIDTH} ft of wall with a room that has a way in.`,
    );
  }

  const mainWidth = round2(Math.min(MAIN_DOOR_WIDTH, entrance.width));
  const frontWall: Wall = { orientation: "horizontal", at: entrance.y, from: entrance.x, to: entrance.x + entrance.width };
  const main = makeDoor({ id: "door_main", kind: "main_entrance", roomA: "exterior", roomB: entrance.id }, frontWall, entrance, mainWidth);

  return { doors: [main, ...interior.values()], notes };
}

/** Lexicographic "a comes before b". */
function comesBefore(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

/** The doors of a finished layout. See `planDoors` for the rules (and for the notes it also returns). */
export function generateDoors(rooms: readonly PlacedRoom[], plotWidth: number, plotHeight: number, options: DoorOptions = {}): Door[] {
  return planDoors(rooms, plotWidth, plotHeight, options).doors;
}
