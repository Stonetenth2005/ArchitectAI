import { fillPlotSpace } from "./fill.js";
import { round2, type PlacedRoom, type PlotFt, type SizedRoom } from "./types.js";

/** Tolerance, in feet, for "fits inside the plot". */
export const FIT_TOLERANCE = 0.01;

/** If the rooms don't fit at full size, they are tried again at each of these linear scales. */
const SHRINK_STEPS = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6] as const;

const NO_ROOMS: ReadonlySet<string> = new Set();

/** A room reshaped to fit the end of a row is never more than this many times deeper than wide. */
const MAX_RESHAPE_ASPECT = 2.5;

export interface PackOptions {
  /** Rooms that may be reshaped (area kept) to fit the end of a row instead of starting a new one. */
  flexibleIds?: ReadonlySet<string>;
  /**
   * Row each room was in last time (0 = front row). When given, two neighbouring rooms that were
   * in different rows are kept in different rows, so taking a room out of a row does not let the
   * rooms behind it slide forward to fill the gap. Rooms without an entry go wherever they fit.
   */
  previousRow?: ReadonlyMap<string, number>;
  /** Stretch the packed rows to use the whole plot (see fill.ts). */
  maximizePlotArea?: boolean;
}

export interface PackResult {
  rooms: PlacedRoom[];
  /** True when every room is inside the plot. */
  fits: boolean;
  /** Linear scale applied to room sides (1 = sizes from the sizing step). */
  scale: number;
}

/**
 * When rows are being kept and a row has become too wide (a larger room was swapped into it),
 * narrows that row's flexible rooms just enough for the row to fit. Each keeps its area by
 * getting deeper, within the same limits as any reshape. If that is not enough the sizes are
 * left alone and the row wraps as usual. Mutates `sizes`.
 *
 * A row that holds a room with a user-set width and is still too wide is fitted by narrowing
 * only its other rooms, in proportion to what each can spare, never below a usable width.
 */
function fitFlexibleRoomsToRows(
  plot: PlotFt,
  rooms: readonly SizedRoom[],
  sizes: { width: number; height: number }[],
  previousRow: ReadonlyMap<string, number>,
  flexibleIds: ReadonlySet<string>,
): void {
  // Consecutive rooms from the same previous row form a run; rooms with no row join the current run.
  const runs: number[][] = [];
  let currentRow: number | undefined;
  rooms.forEach((room, index) => {
    const row = previousRow.get(room.id);
    if (runs.length === 0 || (row !== undefined && currentRow !== undefined && row !== currentRow)) runs.push([]);
    if (row !== undefined) currentRow = row;
    runs[runs.length - 1]!.push(index);
  });

  for (const run of runs) {
    const total = run.reduce((sum, index) => sum + sizes[index]!.width, 0);
    const excess = total - plot.width;
    if (excess <= FIT_TOLERANCE) continue;

    // How much each flexible room in the row can give up.
    const give = run
      .filter((index) => flexibleIds.has(rooms[index]!.id))
      .map((index) => {
        const { width, height } = sizes[index]!;
        const narrowest = Math.max(rooms[index]!.minDimension, Math.sqrt((width * height) / MAX_RESHAPE_ASPECT));
        return { index, spare: Math.max(0, width - narrowest) };
      });
    const spare = give.reduce((sum, g) => sum + g.spare, 0);
    if (spare < excess) {
      if (run.some((index) => rooms[index]!.targetWidthFt !== undefined)) {
        narrowUnpinnedRooms(run, rooms, sizes, excess);
      }
      continue;
    }

    for (const { index, spare: own } of give) {
      const size = sizes[index]!;
      const area = size.width * size.height;
      // Round down so the row is guaranteed to fit.
      const width = Math.floor((size.width - (excess * own) / spare) * 100) / 100;
      const height = round2(area / width);
      if (height <= plot.height) sizes[index] = { width, height };
    }
  }
}

/** Narrows the rooms of a row that have no user-set size until the row is `excess` feet narrower. */
function narrowUnpinnedRooms(
  run: readonly number[],
  rooms: readonly SizedRoom[],
  sizes: { width: number; height: number }[],
  excess: number,
): void {
  const give = run
    .filter((index) => rooms[index]!.targetWidthFt === undefined && rooms[index]!.targetAreaSqFt === undefined)
    .map((index) => ({ index, spare: Math.max(0, sizes[index]!.width - rooms[index]!.minDimension) }));
  const spare = give.reduce((sum, g) => sum + g.spare, 0);
  if (spare < excess) return; // cannot fit this way; the row wraps as usual

  for (const { index, spare: own } of give) {
    const size = sizes[index]!;
    // Round down so the row is guaranteed to fit.
    sizes[index] = { width: Math.floor((size.width - (excess * own) / spare) * 100) / 100, height: size.height };
  }
}

function packAtScale(
  plot: PlotFt,
  rooms: readonly SizedRoom[],
  scale: number,
  options: PackOptions,
): { placed: PlacedRoom[]; depth: number } {
  const flexibleIds = options.flexibleIds ?? NO_ROOMS;

  // Size of every room at this scale: shrunk, but not below the room's safe minimum.
  const sizes = rooms.map((room) => ({
    width: round2(Math.min(plot.width, Math.max(room.width * scale, room.minWidth))),
    height: round2(Math.max(room.height * scale, room.minHeight)),
  }));
  if (options.previousRow) fitFlexibleRoomsToRows(plot, rooms, sizes, options.previousRow, flexibleIds);

  const placed: PlacedRoom[] = [];
  let x = 0;
  let y = 0;
  let shelfDepth = 0;
  let currentRow: number | undefined;

  for (const [index, room] of rooms.entries()) {
    let { width, height } = sizes[index]!;

    // Keep the previous row structure: a room from a different row than the one being filled
    // starts a new row even if there is space left.
    const row = options.previousRow?.get(room.id);
    if (row !== undefined) {
      if (currentRow !== undefined && row !== currentRow && x > 0) {
        y = round2(y + shelfDepth);
        x = 0;
        shelfDepth = 0;
      }
      currentRow = row;
    }

    // This room would stick out past the right edge.
    if (x > 0 && x + width > plot.width + FIT_TOLERANCE) {
      // A flexible room may instead be reshaped (same area, narrower and deeper) to fill what is
      // left of the row, so it can sit beside its neighbour without pushing anything else around.
      const remaining = round2(plot.width - x);
      const reshapedHeight = remaining > 0 ? round2((width * height) / remaining) : Infinity;
      const canReshape =
        flexibleIds.has(room.id) &&
        remaining >= room.minDimension &&
        reshapedHeight <= remaining * MAX_RESHAPE_ASPECT &&
        reshapedHeight <= plot.height;

      if (canReshape) {
        width = remaining;
        height = reshapedHeight;
      } else {
        // Otherwise start a new shelf (row).
        y = round2(y + shelfDepth);
        x = 0;
        shelfDepth = 0;
      }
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
 *
 * See PackOptions for the two optional behaviours the solver uses when changing an existing plan.
 */
export function packLayout(plot: PlotFt, rooms: readonly SizedRoom[], options: PackOptions = {}): PackResult {
  let last: PackResult = { rooms: [], fits: true, scale: 1 };

  for (const scale of SHRINK_STEPS) {
    const { placed, depth } = packAtScale(plot, rooms, scale, options);
    const fits = depth <= plot.height + FIT_TOLERANCE;
    last = { rooms: placed, fits, scale };
    if (fits) break;
  }

  if (options.maximizePlotArea && last.fits) {
    const specs = new Map(rooms.map((room) => [room.id, room]));
    last = { ...last, rooms: fillPlotSpace(plot, last.rooms, specs) };
  }

  return last;
}
