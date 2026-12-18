import { round2, type PlacedRoom, type PlotFt, type SizedRoom } from "./types.js";

/** Gaps smaller than this (feet) are not worth filling. */
const MIN_GAP = 0.05;
/** A stretched room is never more than this many times longer than it is wide. */
const MAX_FILL_ASPECT = 2.5;
/** A strip this thin (feet) left at the back of the plot is closed by deepening the last row. */
const BACK_SNAP = 0.5;
/** How much of the spare depth a row of only small utility rooms gets, relative to a row of main rooms. */
const UTILITY_ROW_WEIGHT = 0.35;

const floor2 = (n: number): number => Math.floor(n * 100 + 1e-6) / 100;

interface Cell {
  room: PlacedRoom;
  /** Width set by the user (explicit width or explicit area): never widened. */
  fixedWidth: boolean;
  /** Depth set by the user (explicit depth or explicit area): never deepened. */
  fixedDepth: boolean;
  /** The user asked for the room to run to the edge on this axis: it takes the free space, uncapped. */
  edgeWidth: boolean;
  edgeDepth: boolean;
  /** Largest area the room may be stretched to (Infinity for main rooms). */
  maxArea: number;
  width: number;
  height: number;
}

/** Deepest a room of this width may be made, given the row depth on offer. */
function heightFor(cell: Cell, rowHeight: number): number {
  if (cell.fixedDepth) return cell.room.height;
  if (cell.edgeDepth) return Math.max(cell.room.height, rowHeight);
  const limit = Math.min(rowHeight, MAX_FILL_ASPECT * cell.width, cell.maxArea / cell.width);
  return Math.max(cell.room.height, limit);
}

/**
 * Stretches one row to the plot width and (as far as each room allows) to `rowHeight`.
 * Returns the depth the row actually ends up with.
 */
function fillRow(cells: Cell[], plotWidth: number, rowHeight: number): number {
  for (const cell of cells) {
    cell.width = cell.room.width;
    cell.height = heightFor(cell, rowHeight);
  }

  // 1. Width: share what is left of the row between the rooms that can still grow, in
  //    proportion to their widths. A room stops at its aspect-ratio or area cap.
  const widest = (cell: Cell): number =>
    cell.fixedWidth
      ? cell.room.width
      : Math.max(cell.room.width, Math.min(MAX_FILL_ASPECT * cell.height, cell.maxArea / cell.height));

  let remaining = plotWidth - cells.reduce((sum, cell) => sum + cell.width, 0);

  // Rooms the user asked to run to the edge come first and take all the free width between them.
  const toEdge = cells.filter((cell) => cell.edgeWidth && !cell.fixedWidth);
  if (toEdge.length > 0 && remaining > 0) {
    const base = toEdge.reduce((sum, cell) => sum + cell.room.width, 0);
    for (const cell of toEdge) cell.width += (remaining * cell.room.width) / base;
    remaining = 0;
  }
  for (let pass = 0; pass <= cells.length && remaining > MIN_GAP; pass++) {
    const growable = cells.filter((cell) => widest(cell) - cell.width > 1e-6);
    if (growable.length === 0) break;
    const base = growable.reduce((sum, cell) => sum + cell.room.width, 0);
    let given = 0;
    for (const cell of growable) {
      const extra = Math.min((remaining * cell.room.width) / base, widest(cell) - cell.width);
      cell.width += extra;
      given += extra;
    }
    remaining -= given;
    if (given < 1e-6) break;
  }

  // 2. Depth: every room that can reaches the back of the row, so the row has one straight back edge.
  let depth = 0;
  for (const cell of cells) {
    cell.width = floor2(cell.width);
    cell.height = floor2(heightFor(cell, rowHeight));
    depth = Math.max(depth, cell.height);
  }

  // Rounding down can leave a hair's width at the end of the row; give it to one room so a
  // filled row ends exactly on the plot edge.
  const sliver = round2(plotWidth - cells.reduce((sum, cell) => sum + cell.width, 0));
  if (sliver > 0 && sliver <= MIN_GAP) {
    const taker = toEdge.at(-1) ?? cells.filter((cell) => !cell.fixedWidth && cell.width > cell.room.width).at(-1);
    if (taker) taker.width = round2(taker.width + sliver);
  }
  return depth;
}

/**
 * Plot-fill pass. Takes a packed layout (rooms in rows, rows front to back) and stretches it to
 * use the plot: rows run the full width, rooms in a row share a back edge, and rows are deepened
 * until the plan reaches the back of the plot.
 *
 * Rooms keep their row and their order, so nothing overlaps and nothing changes places. A room
 * the user gave an explicit area is left exactly as it is, and one given an explicit width or
 * depth keeps that side exactly; small utility rooms stop at a sensible
 * maximum area; no room is stretched past MAX_FILL_ASPECT. Space those limits leave unused stays
 * empty rather than being forced onto a room.
 */
export function fillPlotSpace(
  plot: PlotFt,
  placed: readonly PlacedRoom[],
  specs: ReadonlyMap<string, SizedRoom>,
): PlacedRoom[] {
  if (placed.length === 0) return [];
  // The plot is a fixed boundary: this pass only ever grows rooms into space inside it. If the
  // packed layout already reaches past the plot there is nothing to fill, and it is returned as is.
  const overflows = placed.some(
    (room) => room.x + room.width > plot.width + 0.01 || room.y + room.height > plot.height + 0.01,
  );
  if (overflows) return placed.map((room) => ({ ...room }));

  // Rooms that share a front edge form a row (that is how the packer builds them).
  const rows: Cell[][] = [];
  let rowY: number | undefined;
  for (const room of placed) {
    if (rowY === undefined || room.y !== rowY) {
      rows.push([]);
      rowY = room.y;
    }
    const spec = specs.get(room.id);
    rows[rows.length - 1]!.push({
      room,
      fixedWidth: spec?.targetAreaSqFt !== undefined || spec?.targetWidthFt !== undefined,
      fixedDepth: spec?.targetAreaSqFt !== undefined || spec?.targetDepthFt !== undefined,
      edgeWidth: spec?.fillToEdge === "width" || spec?.fillToEdge === "both",
      edgeDepth: spec?.fillToEdge === "depth" || spec?.fillToEdge === "both",
      maxArea: spec?.maxFillArea ?? Infinity,
      width: room.width,
      height: room.height,
    });
  }

  const baseDepth = rows.map((cells) => Math.max(...cells.map((cell) => cell.room.height)));
  const weight = rows.map((cells, index) => {
    const hasMainRoom = cells.some((cell) => !cell.fixedDepth && (cell.edgeDepth || cell.maxArea === Infinity));
    return baseDepth[index]! * (hasMainRoom ? 1 : UTILITY_ROW_WEIGHT);
  });

  // 3. Depth of each row: share the spare plot depth by weight. A row whose rooms cannot use its
  //    share is frozen at what it could use and the rest is offered to the other rows.
  const depth = [...baseDepth];
  const frozen = rows.map(() => false);
  for (let pass = 0; pass <= rows.length; pass++) {
    const spare = plot.height - depth.reduce((sum, d, index) => sum + (frozen[index] ? d : baseDepth[index]!), 0);
    const open = rows.map((_, index) => index).filter((index) => !frozen[index]);
    const totalWeight = open.reduce((sum, index) => sum + weight[index]!, 0);
    if (open.length === 0) break;

    let newlyFrozen = false;
    for (const index of open) {
      const target = baseDepth[index]! + (spare > MIN_GAP && totalWeight > 0 ? (spare * weight[index]!) / totalWeight : 0);
      const actual = fillRow(rows[index]!, plot.width, target);
      depth[index] = actual;
      if (actual < target - 0.02) {
        frozen[index] = true;
        newlyFrozen = true;
      }
    }
    if (!newlyFrozen) break;
  }

  // A thin strip left along the back of the plot is dead space: close it by deepening the last
  // row, taking with it every room that already reaches the back of that row (pinned depths stay).
  const last = rows.length - 1;
  const strip = round2(plot.height - depth.reduce((sum, d) => sum + d, 0));
  if (strip > 0 && strip <= BACK_SNAP) {
    const rowDepth = depth[last]!;
    const movable = rows[last]!.filter((cell) => !cell.fixedDepth && cell.height >= rowDepth - 0.011);
    if (movable.length > 0) {
      const snapped = round2(rowDepth + strip);
      for (const cell of movable) cell.height = snapped;
      depth[last] = snapped;
    }
  }

  // Lay the stretched rows back out: rooms flush left to right, rows flush front to back.
  const result: PlacedRoom[] = [];
  let y = 0;
  rows.forEach((cells, index) => {
    let x = 0;
    for (const cell of cells) {
      const width = Math.min(cell.width, round2(plot.width - x));
      const height = Math.min(cell.height, round2(plot.height - y));
      result.push({ ...cell.room, x, y, width, height, area: round2(width * height) });
      x = round2(x + width);
    }
    y = round2(y + depth[index]!);
  });
  return result;
}
