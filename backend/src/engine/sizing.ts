import type { ExtractedRequirements, Plot } from "../schemas/plan.schema.js";
import { round2, type PlanState, type PlotFt, type RoomSpec, type SizedRoom, type Zone } from "./types.js";
import type { PersistentConstraint } from "../schemas/improvement.schema.js";

const FT_PER_M = 3.28084;

/** Share of the plot the rooms may claim before they are scaled down (shelf packing wastes some space). */
const AREA_BUDGET = 0.9;

const MAX_ROOMS_PER_ENTRY = 20;
const MAX_ROOMS_TOTAL = 60;

interface SizingEntry {
  /** Standard area in sq ft. */
  area: number;
  /** width / height. */
  aspect: number;
  /** Shortest acceptable side, ft. */
  minDimension: number;
  /** Small utility rooms only: the plot-fill pass never grows the room past this area (sq ft). */
  maxFillArea?: number;
  /** Area the room is never scaled below, sq ft. */
  minArea: number;
  zone: Zone;
}

/** Typical sizes for Indian residential rooms. */
const SIZING_TABLE: Record<string, SizingEntry> = {
  living_room: { area: 180, aspect: 1.3, minDimension: 10, minArea: 120, zone: "public" },
  master_bedroom: { area: 168, aspect: 1.15, minDimension: 10, minArea: 120, zone: "private" },
  bedroom: { area: 132, aspect: 1.1, minDimension: 9, minArea: 90, zone: "private" },
  kitchen: { area: 90, aspect: 1.25, minDimension: 7, minArea: 56, zone: "service" },
  dining: { area: 110, aspect: 1.2, minDimension: 8, minArea: 72, zone: "public" },
  bathroom: { area: 40, aspect: 1.6, minDimension: 4, minArea: 28, maxFillArea: 85, zone: "service" },
  pooja_room: { area: 25, aspect: 1, minDimension: 4, minArea: 16, maxFillArea: 65, zone: "public" },
  balcony: { area: 40, aspect: 2.5, minDimension: 3.5, minArea: 24, maxFillArea: 90, zone: "public" },
  utility: { area: 30, aspect: 1.2, minDimension: 4, minArea: 20, maxFillArea: 60, zone: "service" },
  store: { area: 36, aspect: 1, minDimension: 5, minArea: 25, maxFillArea: 70, zone: "service" },
  study: { area: 80, aspect: 1.1, minDimension: 7, minArea: 56, zone: "private" },
  verandah: { area: 60, aspect: 2.5, minDimension: 4, minArea: 36, zone: "public" },
  corridor: { area: 40, aspect: 4, minDimension: 3, minArea: 24, maxFillArea: 80, zone: "service" },
  parking: { area: 135, aspect: 0.6, minDimension: 8, minArea: 120, zone: "public" },
  staircase: { area: 60, aspect: 0.5, minDimension: 3.5, minArea: 45, maxFillArea: 90, zone: "service" },
};

const FALLBACK_ENTRY: SizingEntry = { area: 80, aspect: 1.2, minDimension: 6, minArea: 48, zone: "service" };

const SIZE_MULTIPLIER = { compact: 0.8, standard: 1, spacious: 1.25 } as const;

const TYPE_ALIASES: Record<string, string> = {
  hall: "living_room",
  living: "living_room",
  drawing_room: "living_room",
  lounge: "living_room",
  dining_room: "dining",
  dining_area: "dining",
  dining_hall: "dining",
  store_room: "store",
  storeroom: "store",
  storage: "store",
  pooja: "pooja_room",
  puja: "pooja_room",
  puja_room: "pooja_room",
  mandir: "pooja_room",
  prayer_room: "pooja_room",
  toilet: "bathroom",
  washroom: "bathroom",
  restroom: "bathroom",
  attached_bathroom: "bathroom",
  common_bathroom: "bathroom",
  car_parking: "parking",
  porch: "parking",
  garage: "parking",
  utility_area: "utility",
  utility_room: "utility",
  wash_area: "utility",
  study_room: "study",
  veranda: "verandah",
  stairs: "staircase",
  stair: "staircase",
  passage: "corridor",
  lobby: "corridor",
};

/** "Pooja Room" -> "pooja_room"; "hall" -> "living_room". */
export function normalizeRoomType(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return TYPE_ALIASES[slug] ?? (slug || "room");
}

/** Shortest usable side, in feet, for a room of this type. */
export function minDimensionFor(type: string): number {
  return sizingEntryFor(type).minDimension;
}

/** Finds the sizing row for a type, including variants such as "guest_bedroom" or "kids_bathroom". */
function sizingEntryFor(type: string): SizingEntry {
  const exact = SIZING_TABLE[type];
  if (exact) return exact;
  const has = (...needles: string[]) => needles.some((needle) => type.includes(needle));
  if (has("master") && has("bed")) return SIZING_TABLE.master_bedroom!;
  if (has("bed")) return SIZING_TABLE.bedroom!;
  if (has("bath", "toilet", "wash")) return SIZING_TABLE.bathroom!;
  if (has("kitchen")) return SIZING_TABLE.kitchen!;
  if (has("living", "hall", "lounge")) return SIZING_TABLE.living_room!;
  if (has("dining")) return SIZING_TABLE.dining!;
  if (has("pooja", "puja", "mandir", "prayer")) return SIZING_TABLE.pooja_room!;
  if (has("balcon")) return SIZING_TABLE.balcony!;
  if (has("store", "storage")) return SIZING_TABLE.store!;
  if (has("stud", "office")) return SIZING_TABLE.study!;
  if (has("park", "garage")) return SIZING_TABLE.parking!;
  if (has("stair")) return SIZING_TABLE.staircase!;
  if (has("utility")) return SIZING_TABLE.utility!;
  if (has("verand")) return SIZING_TABLE.verandah!;
  return FALLBACK_ENTRY;
}

export const zoneForType = (type: string): Zone => sizingEntryFor(type).zone;

const toLabel = (type: string, n: number): string =>
  `${type
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")} ${n}`;

/** Plot in canonical feet. The frontage (x) is the breadth; the depth (y) is the length. */
export function plotToFeet(plot: Plot): PlotFt {
  const factor = plot.unit === "m" ? FT_PER_M : 1;
  const width = round2(plot.breadth * factor);
  const height = round2(plot.length * factor);
  return { width, height, areaSqFt: round2(width * height) };
}

/** Creates `count` new room instances of a type with IDs that don't clash with `existing`. */
export function createRoomSpecs(
  rawType: string,
  count: number,
  existing: readonly RoomSpec[],
  options: { minAreaSqFt?: number } = {},
): RoomSpec[] {
  const type = normalizeRoomType(rawType);
  let highest = 0;
  for (const room of existing) {
    const match = room.id.match(/^(.*)_(\d+)$/);
    if (match && match[1] === type) highest = Math.max(highest, Number(match[2]));
  }

  const created: RoomSpec[] = [];
  for (let i = 1; i <= count; i++) {
    const n = highest + i;
    created.push({
      id: `${type}_${n}`,
      type,
      label: toLabel(type, n),
      zone: zoneForType(type),
      ...(options.minAreaSqFt !== undefined ? { minAreaSqFt: options.minAreaSqFt } : {}),
    });
  }
  return created;
}

const ZONE_RANK: Record<Zone, number> = { public: 0, service: 1, private: 2 };

/**
 * Turns extracted requirements into the engine's starting state: one RoomSpec per room
 * (bedroom x2 -> bedroom_1, bedroom_2), ordered public -> service -> private, with attached
 * rooms placed right after their parent and tied to it by an "adjacent" constraint.
 */
export function initialPlanState(requirements: ExtractedRequirements): { state: PlanState; warnings: string[] } {
  const warnings: string[] = [];
  const rooms: RoomSpec[] = [];
  const pendingAttachments: { roomIds: string[]; parentType: string }[] = [];

  for (const entry of requirements.rooms) {
    let count = entry.count;
    if (count > MAX_ROOMS_PER_ENTRY) {
      warnings.push(`Only ${MAX_ROOMS_PER_ENTRY} of the ${count} requested "${entry.type}" rooms were planned.`);
      count = MAX_ROOMS_PER_ENTRY;
    }
    count = Math.min(count, MAX_ROOMS_TOTAL - rooms.length);
    if (count <= 0) {
      warnings.push(`Room limit of ${MAX_ROOMS_TOTAL} reached; "${entry.type}" was left out.`);
      continue;
    }

    const created = createRoomSpecs(entry.type, count, rooms, { minAreaSqFt: entry.minAreaSqFt });
    rooms.push(...created);
    if (entry.attachedTo) {
      pendingAttachments.push({ roomIds: created.map((r) => r.id), parentType: normalizeRoomType(entry.attachedTo) });
    }
  }

  // Resolve "attached to master bedroom" to concrete room IDs, spreading several attached rooms
  // over several parents (2 bathrooms attached to "bedroom" -> bedroom_1 and bedroom_2).
  const constraints: PersistentConstraint[] = [];
  for (const { roomIds, parentType } of pendingAttachments) {
    const parents = rooms.filter((r) => r.type === parentType && !roomIds.includes(r.id));
    if (parents.length === 0) {
      warnings.push(`No "${parentType.replace(/_/g, " ")}" exists to attach ${roomIds.join(", ")} to.`);
      continue;
    }
    roomIds.forEach((roomId, i) => {
      const parent = parents[i % parents.length]!;
      const room = rooms.find((r) => r.id === roomId)!;
      room.attachedTo = parent.id;
      room.zone = parent.zone;
      constraints.push({ type: "adjacent", subject: roomId, target: parent.id });
    });
  }

  // Zone order, keeping the requested order within a zone and attached rooms beside their parent.
  const independent = rooms.filter((r) => !r.attachedTo);
  const ordered: RoomSpec[] = [];
  for (const room of [...independent].sort((a, b) => ZONE_RANK[a.zone] - ZONE_RANK[b.zone])) {
    ordered.push(room, ...rooms.filter((r) => r.attachedTo === room.id));
  }

  return {
    state: {
      rooms: ordered,
      constraints,
      floors: requirements.floors,
      ...(requirements.facingDirection ? { facingDirection: requirements.facingDirection } : {}),
      generalPreferences: requirements.generalPreferences,
    },
    warnings,
  };
}

/**
 * Gives every room a target width and height.
 * Area = explicit target, else the table's standard area x size preference; never below the
 * user's stated minimum. If everything together exceeds the plot's area budget, rooms are scaled
 * down proportionally, but never below their safe minimum area.
 */
export function sizeRooms(specs: readonly RoomSpec[], plot: PlotFt): { rooms: SizedRoom[]; warnings: string[] } {
  const warnings: string[] = [];

  const plans = specs.map((spec) => {
    const entry = sizingEntryFor(spec.type);
    const wanted = spec.targetAreaSqFt ?? entry.area * SIZE_MULTIPLIER[spec.sizePreference ?? "standard"];
    const floor = Math.max(entry.minArea, spec.minAreaSqFt ?? 0);
    if (spec.targetAreaSqFt !== undefined && spec.targetAreaSqFt < entry.minArea) {
      warnings.push(
        `${spec.label}: ${spec.targetAreaSqFt} sq ft is below the safe minimum, so ${entry.minArea} sq ft was used.`,
      );
    }
    return { spec, entry, floor, area: Math.max(wanted, floor), pinned: false };
  });

  const budget = plot.areaSqFt * AREA_BUDGET;
  const total = plans.reduce((sum, p) => sum + p.area, 0);

  if (total > budget) {
    // Scale down together; rooms that hit their floor are pinned there and the rest absorb the difference.
    for (let pass = 0; pass < plans.length + 1; pass++) {
      const pinnedArea = plans.filter((p) => p.pinned).reduce((sum, p) => sum + p.floor, 0);
      const free = plans.filter((p) => !p.pinned);
      const freeArea = free.reduce((sum, p) => sum + p.area, 0);
      if (free.length === 0) break;
      const scale = Math.max(0, (budget - pinnedArea) / freeArea);
      const newlyPinned = free.filter((p) => p.area * scale < p.floor);
      if (newlyPinned.length === 0) {
        for (const p of free) p.area *= scale;
        break;
      }
      for (const p of newlyPinned) p.pinned = true;
    }
    for (const p of plans) if (p.pinned) p.area = p.floor;

    const scaledTotal = plans.reduce((sum, p) => sum + p.area, 0);
    if (scaledTotal > plot.areaSqFt) {
      warnings.push(
        `Even at minimum sizes the rooms need about ${Math.round(scaledTotal)} sq ft, more than the ${Math.round(plot.areaSqFt)} sq ft plot.`,
      );
    } else {
      warnings.push(
        `Rooms were scaled down to about ${Math.round((scaledTotal / total) * 100)}% of their preferred size to fit the plot.`,
      );
    }
  }

  const rooms = plans.map(({ spec, entry, area, floor }): SizedRoom => {
    let width = Math.sqrt(area * entry.aspect);
    let height = area / width;

    // Keep the short side usable.
    if (width < entry.minDimension && width <= height) {
      width = entry.minDimension;
      height = area / width;
    } else if (height < entry.minDimension && height < width) {
      height = entry.minDimension;
      width = area / height;
    }

    // Never wider or deeper than the plot itself.
    if (width > plot.width) {
      width = plot.width;
      height = area / width;
    }
    if (height > plot.height) {
      height = plot.height;
      width = Math.min(area / height, plot.width);
    }

    // A side the user set explicitly is used exactly. The other side keeps the size worked out
    // above (it is not scaled to compensate), and the plot is never exceeded.
    const pinnedWidth = spec.targetWidthFt !== undefined;
    const pinnedDepth = spec.targetDepthFt !== undefined;
    if (pinnedWidth) {
      if (spec.targetWidthFt! > plot.width) {
        warnings.push(`${spec.label}: a width of ${spec.targetWidthFt} ft is wider than the plot, so ${plot.width} ft was used.`);
      }
      width = Math.min(spec.targetWidthFt!, plot.width);
    }
    if (pinnedDepth) {
      if (spec.targetDepthFt! > plot.height) {
        warnings.push(`${spec.label}: a depth of ${spec.targetDepthFt} ft is deeper than the plot, so ${plot.height} ft was used.`);
      }
      height = Math.min(spec.targetDepthFt!, plot.height);
    }

    // Smallest the layout step may make this room: its floor area, and no side under the usable
    // minimum. A pinned side may not be shrunk at all.
    const floorScale = Math.min(1, Math.sqrt(floor / area));
    return {
      ...spec,
      width: round2(width),
      height: round2(height),
      minWidth: pinnedWidth ? round2(width) : round2(Math.min(width, Math.max(width * floorScale, entry.minDimension))),
      minHeight: pinnedDepth
        ? round2(height)
        : round2(Math.min(height, Math.max(height * floorScale, entry.minDimension))),
      minDimension: entry.minDimension,
      ...(entry.maxFillArea !== undefined ? { maxFillArea: Math.max(entry.maxFillArea, round2(width * height)) } : {}),
    };
  });

  return { rooms, warnings };
}
