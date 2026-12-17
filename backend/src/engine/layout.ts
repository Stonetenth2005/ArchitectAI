import { round2, type PlacedRoom, type PlotFt, type SizedRoom } from "./types.js";

/** Tolerance, in feet, for "fits inside the plot". */
export const FIT_TOLERANCE = 0.01;

/** If the rooms don't fit at full size, they are tried again at each of these linear scales. */
const SHRINK_STEPS = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6] as const;

export interface PackResult {
  rooms: PlacedRoom[];
  /** True when every room is inside the plot. */
  fits: boolean;
  /** Linear scale applied to room sides (1 = sizes from the sizing step). */
  scale: number;
}

function packAtScale(plot: PlotFt, rooms: readonly SizedRoom[], scale: number): { placed: PlacedRoom[]; depth: number } {
  const placed: PlacedRoom[] = [];
  let x = 0;
  let y = 0;
  let shelfDepth = 0;

  for (const room of rooms) {
    // Shrink, but not below the room's safe minimum.
    const width = round2(Math.min(plot.width, Math.max(room.width * scale, room.minWidth)));
    const height = round2(Math.max(room.height * scale, room.minHeight));

    // Start a new shelf (row) when this room would stick out past the right edge.
    if (x > 0 && x + width > plot.width + FIT_TOLERANCE) {
      y = round2(y + shelfDepth);
      x = 0;
      shelfDepth = 0;
    }

    placed.push({
      id: room.id,
      type: room.type,
      label: room.label,
      zone: room.zone,
      x,
      y,
      width,
      height,
      area: round2(width * height),
    });

    x = round2(x + width);
    shelfDepth = Math.max(shelfDepth, height);
  }

  return { placed, depth: round2(y + shelfDepth) };
}

/**
 * Deterministic shelf packing. Rooms are laid out in the order given, left to right in rows
 * ("shelves") starting at the front of the plot and moving back; each row is as deep as its
 * deepest room. Callers put public rooms first so they end up at the front, private rooms behind.
 *
 * Because every room in a row starts where the previous one ended, and every row starts where
 * the previous row's deepest room ended, rooms can never overlap.
 */
export function packLayout(plot: PlotFt, rooms: readonly SizedRoom[]): PackResult {
  let last: PackResult = { rooms: [], fits: true, scale: 1 };

  for (const scale of SHRINK_STEPS) {
    const { placed, depth } = packAtScale(plot, rooms, scale);
    const fits = depth <= plot.height + FIT_TOLERANCE;
    last = { rooms: placed, fits, scale };
    if (fits) break;
  }

  return last;
}
