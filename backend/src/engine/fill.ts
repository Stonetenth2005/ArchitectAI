import { round2, type PlacedRoom, type PlotFt, type SizedRoom } from "./types.js";

/** Gaps smaller than this (feet) are not worth filling. */
const MIN_GAP = 0.05;
/** A stretched room is never more than this many times longer than it is wide. */
const MAX_FILL_ASPECT = 2.5;
/** A strip this thin (feet) left at the back of the plot is closed by deepening the last row. */
const BACK_SNAP = 0.5;
/** How much of the spare depth a row of only small utility rooms gets, relative to a row of main rooms. */
const UTILITY_ROW_WEIGHT = 0.35;

/** Two rooms closer than this (feet) touch; an overlap smaller than this is not an overlap. */
const TOUCH = 0.011;

const floor2 = (n: number): number => Math.floor(n * 100 + 1e-6) / 100;
const ceil2 = (n: number): number => Math.ceil(n * 100 - 1e-6) / 100;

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
 * Returns the depth the row actually ends up with: where the next row may start.
 *
 * `baseDepth` is the depth the row had when it was packed, measured to the front of the row
 * behind it. A room that was already deeper than that runs up beside the next row instead of
 * holding it back, so it keeps its own depth and is left out of the row's depth.
 */
function fillRow(cells: Cell[], plotWidth: number, rowHeight: number, baseDepth: number): number {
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
    if (cell.room.height <= baseDepth + TOUCH || cell.height <= rowHeight + TOUCH) depth = Math.max(depth, cell.height);
  }
  if (depth === 0) depth = Math.min(rowHeight, Math.max(...cells.map((cell) => cell.height)));

  // Rounding down can leave a hair's width at the end of the row; give it to one room so a
  // filled row ends exactly on the plot edge.
  const sliver = round2(plotWidth - cells.reduce((sum, cell) => sum + cell.width, 0));
  if (sliver > 0 && sliver <= MIN_GAP) {
    const taker = toEdge.at(-1) ?? cells.filter((cell) => !cell.fixedWidth && cell.width > cell.room.width).at(-1);
    if (taker) taker.width = round2(taker.width + sliver);
  }
  return depth;
}

/** True when two rooms overlap side to side (their x spans share more than a touching edge). */
const overlapsAcross = (a: PlacedRoom, b: PlacedRoom): boolean =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > TOUCH;

/** Every room inside the plot, and no two rooms overlapping. */
function isSound(plot: PlotFt, rooms: readonly PlacedRoom[]): boolean {
  for (const [index, room] of rooms.entries()) {
    if (room.x < -TOUCH || room.y < -TOUCH || room.x + room.width > plot.width + TOUCH || room.y + room.height > plot.height + TOUCH) {
      return false;
    }
    for (const other of rooms.slice(index + 1)) {
      const overlapY = Math.min(room.y + room.height, other.y + other.height) - Math.max(room.y, other.y);
      if (overlapY > TOUCH && overlapsAcross(room, other)) return false;
    }
  }
  return true;
}

/**
 * The row-by-row part of the fill pass: rows run the full width and share the spare plot depth.
 * Returns null when the stretched rows cannot be laid out (see `fillPlotSpace`).
 */
function stretchRows(
  plot: PlotFt,
  placed: readonly PlacedRoom[],
  specs: ReadonlyMap<string, SizedRoom>,
  freezeWidths: boolean,
): PlacedRoom[] | null {
  // Rooms that share a front edge form a row (that is how the packer builds them).
  const rows: Cell[][] = [];
  const fronts: number[] = [];
  for (const room of placed) {
    if (fronts.length === 0 || room.y !== fronts[fronts.length - 1]) {
      rows.push([]);
      fronts.push(room.y);
    }
    const spec = specs.get(room.id);
    rows[rows.length - 1]!.push({
      room,
      fixedWidth: freezeWidths || spec?.targetAreaSqFt !== undefined || spec?.targetWidthFt !== undefined,
      fixedDepth: spec?.targetAreaSqFt !== undefined || spec?.targetDepthFt !== undefined,
      edgeWidth: !freezeWidths && (spec?.fillToEdge === "width" || spec?.fillToEdge === "both"),
      edgeDepth: spec?.fillToEdge === "depth" || spec?.fillToEdge === "both",
      maxArea: spec?.maxFillArea ?? Infinity,
      width: room.width,
      height: room.height,
    });
  }

  // Depth of a row = how far behind it the next row starts. That is not always its deepest room:
  // a room may be deeper than its row and run up beside the row behind (see the packer).
  const packedBack = Math.max(...placed.map((room) => room.y + room.height));
  const baseDepth = rows.map((_, index) => round2((fronts[index + 1] ?? packedBack) - fronts[index]!));
  const weight = rows.map((cells, index) => {
    const hasMainRoom = cells.some((cell) => !cell.fixedDepth && (cell.edgeDepth || cell.maxArea === Infinity));
    return baseDepth[index]! * (hasMainRoom ? 1 : UTILITY_ROW_WEIGHT);
  });

  // Depth of each row: share the spare plot depth by weight. A row whose rooms cannot use its
  // share is frozen at what it could use and the rest is offered to the other rows.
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
      const actual = fillRow(rows[index]!, plot.width, target, baseDepth[index]!);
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
    const movable = rows[last]!.filter((cell) => !cell.fixedDepth && Math.abs(cell.height - rowDepth) <= TOUCH);
    if (movable.length > 0) {
      const snapped = round2(rowDepth + strip);
      for (const cell of movable) cell.height = snapped;
      depth[last] = snapped;
    }
  }

  // Lay the stretched rows back out: rooms flush left to right, rows flush front to back.
  const result: PlacedRoom[] = [];
  let y = 0;
  for (const [index, cells] of rows.entries()) {
    let x = 0;
    for (const cell of cells) {
      const width = Math.min(cell.width, round2(plot.width - x));
      const height = Math.min(cell.height, round2(plot.height - y));
      // Trimming is only for rounding. A room that would have to lose real depth does not fit here.
      if (width <= 0 || height < cell.room.height - 0.02) return null;
      result.push({ ...cell.room, x, y, width, height, area: round2(width * height) });
      x = round2(x + width);
    }
    y = round2(y + depth[index]!);
  }
  return isSound(plot, result) ? result : null;
}

/**
 * The per-room part of the fill pass. Each room is deepened on its own into whatever free space
 * lies directly behind it, and then directly in front of it, stopping at the plot boundary or at
 * the first room whose x span overlaps its own. Rooms beside it, in its own row or any other,
 * do not limit it: a row has no common depth.
 *
 * The limits are those of the rest of the fill pass: a depth the user set is never changed, a
 * room is not made more than MAX_FILL_ASPECT times deeper than wide, and a small utility room
 * stops at its maximum area. A room the user asked to run to the edge in depth has no cap.
 *
 * Growing forward stops at the back of the shallowest room of the row in front, so the room is
 * still recognisably in its own row (see `rowIndexes` in layout.ts). Mutates `rooms`.
 */
function growIntoFreeSpace(
  plot: PlotFt,
  rooms: PlacedRoom[],
  specs: ReadonlyMap<string, SizedRoom>,
  rowOf: ReadonlyMap<string, number>,
): void {
  /** Deepest this room may be made. */
  const deepest = (room: PlacedRoom): number => {
    const spec = specs.get(room.id);
    if (spec?.targetAreaSqFt !== undefined || spec?.targetDepthFt !== undefined) return room.height;
    if (spec?.fillToEdge === "depth" || spec?.fillToEdge === "both") return Infinity;
    return Math.max(room.height, Math.min(MAX_FILL_ASPECT * room.width, (spec?.maxFillArea ?? Infinity) / room.width));
  };

  // Back: up to the front of the nearest room behind, or the back of the plot.
  for (const room of rooms) {
    const limit = deepest(room);
    if (limit <= room.height + MIN_GAP) continue;
    const back = room.y + room.height;
    let free = plot.height;
    for (const other of rooms) {
      if (other !== room && other.y >= back - TOUCH && overlapsAcross(room, other)) free = Math.min(free, other.y);
    }
    const height = floor2(Math.min(free - room.y, limit));
    if (height - room.height > MIN_GAP) {
      room.height = height;
      room.area = round2(room.width * height);
    }
  }

  // Front: down to the back of the nearest room in front.
  const nearestBack = new Map<number, number>();
  for (const room of rooms) {
    const row = rowOf.get(room.id)!;
    nearestBack.set(row, Math.min(nearestBack.get(row) ?? Infinity, room.y + room.height));
  }
  for (const room of rooms) {
    const row = rowOf.get(room.id)!;
    const limit = deepest(room);
    if (row === 0 || limit <= room.height + MIN_GAP) continue;
    const back = room.y + room.height;
    let free = nearestBack.get(row - 1) ?? room.y;
    for (const other of rooms) {
      if (other !== room && other.y + other.height <= room.y + TOUCH && overlapsAcross(room, other)) {
        free = Math.max(free, other.y + other.height);
      }
    }
    const y = ceil2(Math.max(free, back - limit));
    if (room.y - y > MIN_GAP) {
      room.y = y;
      room.height = round2(back - y);
      room.area = round2(room.width * room.height);
    }
  }
}

/**
 * Plot-fill pass. Takes a packed layout (rooms in rows, rows front to back) and stretches it to
 * use the plot, in two steps.
 *
 * 1. Row by row: rows run the full width, and the spare plot depth is shared between the rows so
 *    the plan reaches the back of the plot.
 * 2. Room by room: every room is then deepened on its own into the free space directly behind or
 *    in front of it. A room is only ever stopped by the plot boundary or by a room whose x span
 *    overlaps its own, never by the depth of the rooms beside it. So where a small room sits
 *    alone in a row, the rooms in front of the rest of that row run up beside it.
 *
 * Rooms keep their row and their order, so nothing changes places. A room the user gave an
 * explicit area is left exactly as it is, and one given an explicit width or depth keeps that
 * side exactly; small utility rooms stop at a sensible maximum area; no room is stretched past
 * MAX_FILL_ASPECT. Space those limits leave unused stays empty rather than being forced onto a
 * room.
 *
 * When a room is deeper than its row (it runs up beside the row behind), widening the rows can
 * push a room of the row behind into it. The rows are then stretched in depth only, and if that
 * fails too the packed layout is kept. Step 2 runs in every case.
 */
export function fillPlotSpace(
  plot: PlotFt,
  placed: readonly PlacedRoom[],
  specs: ReadonlyMap<string, SizedRoom>,
): PlacedRoom[] {
  if (placed.length === 0) return [];
  const packed = placed.map((room) => ({ ...room }));
  // The plot is a fixed boundary: this pass only ever grows rooms into space inside it. If the
  // packed layout already reaches past the plot there is nothing to fill, and it is returned as is.
  const overflows = placed.some(
    (room) => room.x + room.width > plot.width + 0.01 || room.y + room.height > plot.height + 0.01,
  );
  if (overflows) return packed;

  const rows = [...new Set(placed.map((room) => room.y))];
  const rowOf = new Map(placed.map((room) => [room.id, rows.indexOf(room.y)]));

  const rooms = stretchRows(plot, placed, specs, false) ?? stretchRows(plot, placed, specs, true) ?? packed;
  growIntoFreeSpace(plot, rooms, specs, rowOf);
  return rooms;
}
