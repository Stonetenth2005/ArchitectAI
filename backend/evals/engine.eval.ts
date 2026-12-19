/**
 * Deterministic evals for the layout engine. No network, no API key, no database.
 *
 *   npm run eval
 *
 * Every geometric property is re-checked here with code that does not share anything with the
 * engine's own validator, so a bug in the validator cannot hide a bug in the solver.
 */
import { applyImprovementPatch, buildPlan, initialPlanState, plotToFeet, type BuiltPlan, type PlacedRoom } from "../src/engine/index.js";
import { planImprovementPatchSchema, type PlanImprovementPatch } from "../src/schemas/improvement.schema.js";
import type { ExtractedRequirements, Plot } from "../src/schemas/plan.schema.js";
import { check, expect, report } from "./harness.js";

const EPS = 0.02;

type RoomRequest = ExtractedRequirements["rooms"][number];

const requirements = (rooms: RoomRequest[], extra: Partial<ExtractedRequirements> = {}): ExtractedRequirements => ({
  transcript: "",
  rooms,
  floors: 1,
  generalPreferences: [],
  ambiguities: [],
  ...extra,
});

const room = (type: string, count = 1, extra: Partial<RoomRequest> = {}): RoomRequest => ({ type, count, ...extra });

/** Mirrors POST /generate: requirements -> starting state -> built plan. */
function generate(plot: Plot, reqs: ExtractedRequirements): BuiltPlan {
  const initial = initialPlanState(reqs);
  return buildPlan(plot, initial.state, { warnings: initial.warnings, lockedPlot: plotToFeet(plot) });
}

/** Mirrors POST /improve after the LLM step: patch -> new state -> rebuilt plan anchored on the old one. */
function improve(plot: Plot, base: BuiltPlan, edits: Partial<PlanImprovementPatch>) {
  const patch = planImprovementPatchSchema.parse({ transcript: "eval", changeSummary: "eval", ...edits });
  const applied = applyImprovementPatch(base.state, patch, base.rooms);
  const built =
    applied.changed && !applied.plotLocked
      ? buildPlan(plot, applied.state, { warnings: applied.notes, previousRooms: base.rooms, swaps: applied.swaps, lockedPlot: base.plot })
      : undefined;
  return { applied, built };
}

// ---- Independent geometry checks ------------------------------------------------------------

function outOfBounds(plan: BuiltPlan): string[] {
  return plan.rooms
    .filter((r) => r.x < -EPS || r.y < -EPS || r.x + r.width > plan.plot.width + EPS || r.y + r.height > plan.plot.height + EPS)
    .map((r) => r.id);
}

function overlaps(plan: BuiltPlan): string[] {
  const found: string[] = [];
  for (let i = 0; i < plan.rooms.length; i++) {
    for (let j = i + 1; j < plan.rooms.length; j++) {
      const a = plan.rooms[i]!;
      const b = plan.rooms[j]!;
      const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (w > EPS && h > EPS) found.push(`${a.id}/${b.id}`);
    }
  }
  return found;
}

/** Rooms that cannot be walked to from the main entrance through the plan's doors. */
function unreachable(plan: BuiltPlan): string[] {
  const links = new Map<string, string[]>();
  const link = (a: string, b: string) => links.set(a, [...(links.get(a) ?? []), b]);
  for (const door of plan.doors) {
    link(door.roomA, door.roomB);
    link(door.roomB, door.roomA);
  }
  const seen = new Set<string>(["exterior"]);
  const queue = ["exterior"];
  while (queue.length > 0) {
    for (const next of links.get(queue.shift()!) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return plan.rooms.filter((r) => !seen.has(r.id)).map((r) => r.id);
}

/**
 * Doors that are not on a wall both of their rooms actually have. Rooms in a row can have
 * different depths, so the wall two neighbours share is only the stretch where they overlap:
 * a door must lie on the line between them and inside both rooms' extent along it.
 */
function misplacedDoors(plan: BuiltPlan): string[] {
  const rooms = new Map(plan.rooms.map((r) => [r.id, r]));
  const bad: string[] = [];
  for (const door of plan.doors) {
    const along = door.orientation === "vertical" ? ("y" as const) : ("x" as const);
    const across = along === "y" ? ("x" as const) : ("y" as const);
    const size = (r: PlacedRoom, axis: "x" | "y") => (axis === "x" ? r.width : r.height);
    const from = door[along];
    const to = door[along] + door.width;
    const sides = [door.roomA, door.roomB].filter((id) => id !== "exterior").map((id) => rooms.get(id));
    if (door.width <= 0 || sides.some((r) => !r)) {
      bad.push(`${door.id}: no such room or no width`);
      continue;
    }
    for (const r of sides as PlacedRoom[]) {
      const onEdge = Math.abs(door[across] - r[across]) <= 0.06 || Math.abs(door[across] - (r[across] + size(r, across))) <= 0.06;
      const inside = from >= r[along] - EPS && to <= r[along] + size(r, along) + EPS;
      if (!onEdge || !inside) bad.push(`${door.id} (${along} ${from} to ${round(to)}) is off the wall of ${r.id}`);
    }
    // The two rooms must be on opposite sides of the wall.
    if (sides.length === 2) {
      const [a, b] = sides as [PlacedRoom, PlacedRoom];
      const touching = Math.abs(a[across] + size(a, across) - b[across]) <= 0.06 || Math.abs(b[across] + size(b, across) - a[across]) <= 0.06;
      if (!touching) bad.push(`${door.id}: ${a.id} and ${b.id} do not share that wall`);
    }
  }
  return bad;
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Every hard property a drawable plan must have. `reachable: false` skips the walk from the
 * entrance, for plans where the user deliberately removed a room's only door.
 */
function expectSound(plan: BuiltPlan, options: { reachable?: boolean } = {}): void {
  expect(plan.validation.isValid, `validator rejected the plan: ${plan.validation.errors.join(" ")}`);
  expect(outOfBounds(plan).length === 0, `rooms outside the plot: ${outOfBounds(plan).join(", ")}`);
  expect(overlaps(plan).length === 0, `overlapping rooms: ${overlaps(plan).join(", ")}`);
  expect(plan.rooms.every((r) => r.width > 0 && r.height > 0), "a room has no size");
  expect(new Set(plan.rooms.map((r) => r.id)).size === plan.rooms.length, "duplicate room ids");
  expect(plan.doors.filter((d) => d.kind === "main_entrance").length === 1, "the plan does not have exactly one main entrance");
  expect(misplacedDoors(plan).length === 0, `doors off their wall: ${misplacedDoors(plan).join("; ")}`);
  if (options.reachable ?? true) expect(unreachable(plan).length === 0, `rooms with no route from the entrance: ${unreachable(plan).join(", ")}`);
}

const byId = (plan: BuiltPlan, id: string): PlacedRoom => {
  const found = plan.rooms.find((r) => r.id === id);
  expect(found, `room ${id} is not in the plan`);
  return found;
};
const centre = (r: PlacedRoom) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
const totalRooms = (reqs: ExtractedRequirements) => reqs.rooms.reduce((sum, r) => sum + r.count, 0);
const hasDoor = (plan: BuiltPlan, a: string, b: string) =>
  plan.doors.some((d) => (d.roomA === a && d.roomB === b) || (d.roomA === b && d.roomB === a));

// ---- 1. Generation --------------------------------------------------------------------------

const ft = (breadth: number, length: number): Plot => ({ length, breadth, unit: "ft" });

const GENERATION: { name: string; plot: Plot; reqs: ExtractedRequirements }[] = [
  { name: "1BHK on 20x30 ft", plot: ft(20, 30), reqs: requirements([room("bedroom"), room("living room"), room("kitchen"), room("bathroom")]) },
  { name: "2BHK on 30x40 ft", plot: ft(30, 40), reqs: requirements([room("bedroom", 2), room("living room"), room("kitchen"), room("bathroom", 2)]) },
  {
    name: "3BHK + attached bath + pooja on 30x50 ft",
    plot: ft(30, 50),
    reqs: requirements([
      room("master bedroom"),
      room("bedroom", 2),
      room("living room"),
      room("kitchen"),
      room("bathroom", 1, { attachedTo: "master bedroom" }),
      room("bathroom"),
      room("pooja room"),
    ]),
  },
  {
    name: "3BHK + dining, study, balcony, parking on 40x60 ft",
    plot: ft(40, 60),
    reqs: requirements([
      room("master bedroom"),
      room("bedroom", 2),
      room("living room"),
      room("dining room"),
      room("kitchen"),
      room("bathroom", 3),
      room("study"),
      room("balcony"),
      room("parking"),
    ]),
  },
  {
    name: "4BHK villa on 50x80 ft",
    plot: ft(50, 80),
    reqs: requirements([
      room("master bedroom"),
      room("bedroom", 3),
      room("living room"),
      room("dining room"),
      room("kitchen"),
      room("bathroom", 4),
      room("pooja room"),
      room("store room"),
      room("utility"),
      room("verandah"),
      room("parking"),
    ]),
  },
  { name: "2BHK on a metric 9x12 m plot", plot: { length: 12, breadth: 9, unit: "m" }, reqs: requirements([room("bedroom", 2), room("living room"), room("kitchen"), room("bathroom")]) },
  { name: "wide, shallow plot 60x25 ft", plot: ft(60, 25), reqs: requirements([room("bedroom", 2), room("living room"), room("kitchen"), room("bathroom", 2)]) },
  { name: "narrow, deep plot 18x60 ft", plot: ft(18, 60), reqs: requirements([room("bedroom", 2), room("living room"), room("kitchen"), room("bathroom")]) },
  { name: "spoken aliases (hall, mandir, washroom, store room)", plot: ft(30, 45), reqs: requirements([room("bedroom", 2), room("hall"), room("kitchen"), room("washroom"), room("mandir"), room("store room")]) },
  { name: "duplex request is drawn on one floor, with a warning", plot: ft(30, 40), reqs: requirements([room("bedroom", 3), room("living room"), room("kitchen"), room("bathroom", 2), room("staircase")], { floors: 2 }) },
];

for (const scenario of GENERATION) {
  await check("1. Generation: sound plan from requirements", scenario.name, () => {
    const plan = generate(scenario.plot, scenario.reqs);
    expectSound(plan);
    expect(plan.rooms.length === totalRooms(scenario.reqs), `asked for ${totalRooms(scenario.reqs)} rooms, drew ${plan.rooms.length}`);
    expect(plan.validation.unsatisfiedConstraints.length === 0, `unmet rules: ${plan.validation.unsatisfiedConstraints.map((c) => c.description).join("; ")}`);
    if (scenario.reqs.floors > 1) expect(plan.validation.warnings.some((w) => /single-floor/i.test(w)), "no warning that only one floor was drawn");
    return `${plan.rooms.length} rooms, ${plan.doors.length} doors, ${plan.validation.utilizationPercent}% of plot used`;
  });
}

await check("1. Generation: sound plan from requirements", "an attached bathroom touches and opens into its bedroom", () => {
  const plan = generate(GENERATION[2]!.plot, GENERATION[2]!.reqs);
  const bath = plan.state.rooms.find((r) => r.attachedTo);
  expect(bath?.attachedTo, "no room is marked as attached");
  expect(hasDoor(plan, bath.id, bath.attachedTo), `no door between ${bath.id} and ${bath.attachedTo}`);
});

await check("1. Generation: sound plan from requirements", "a stated minimum area is honoured", () => {
  const plan = generate(ft(40, 60), requirements([room("bedroom", 1, { minAreaSqFt: 200 }), room("living room"), room("kitchen"), room("bathroom")]));
  expectSound(plan);
  const area = byId(plan, "bedroom_1").area;
  expect(area >= 200 - 1, `bedroom is ${area} sq ft, asked for at least 200`);
  return `${area} sq ft`;
});

await check("1. Generation: sound plan from requirements", "same input gives the same plan (determinism)", () => {
  for (const scenario of GENERATION) {
    const a = JSON.stringify(generate(scenario.plot, scenario.reqs));
    const b = JSON.stringify(generate(scenario.plot, scenario.reqs));
    expect(a === b, `two builds of "${scenario.name}" differ`);
  }
});

await check("1. Generation: sound plan from requirements", "an impossible programme is flagged, never drawn out of bounds", () => {
  const plan = generate(ft(20, 30), requirements([room("bedroom", 6), room("living room"), room("kitchen"), room("bathroom", 4), room("parking")]));
  if (plan.validation.isValid) {
    expectSound(plan);
    return "fitted at reduced sizes";
  }
  expect(plan.validation.errors.length > 0, "invalid plan carries no error message");
  return "refused as not fitting";
});

// ---- 2. Improvement -------------------------------------------------------------------------

const BASE_PLOT = ft(40, 60);
const BASE_REQS = requirements([
  room("master bedroom"),
  room("bedroom", 2),
  room("living room"),
  room("dining room"),
  room("kitchen"),
  room("bathroom", 2),
  room("pooja room"),
]);
const base = generate(BASE_PLOT, BASE_REQS);
const SUITE_2 = "2. Improvement: a patch does what was asked";

/** Applies `edits` to the base plan and returns the rebuilt, sound plan. */
function improved(edits: Partial<PlanImprovementPatch>): BuiltPlan {
  const { applied, built } = improve(BASE_PLOT, base, edits);
  expect(applied.changed, `the patch changed nothing (${applied.notes.join(" ")})`);
  expect(built, "no plan was rebuilt");
  expectSound(built);
  return built;
}

const expectRuleMet = (plan: BuiltPlan) =>
  expect(plan.validation.unsatisfiedConstraints.length === 0, `unmet: ${plan.validation.unsatisfiedConstraints.map((c) => `${c.description} (${c.reason ?? "no reason"})`).join("; ")}`);

await check(SUITE_2, "base plan for this suite is sound", () => expectSound(base));

await check(SUITE_2, "move: pooja room left of bedroom 1", () => {
  const plan = improved({ addConstraints: [{ type: "relative", subject: "pooja_room_1", relation: "left_of", target: "bedroom_1" }] });
  expectRuleMet(plan);
  expect(centre(byId(plan, "pooja_room_1")).x < centre(byId(plan, "bedroom_1")).x, "the pooja room is not to the left");
});

await check(SUITE_2, "move: kitchen behind the dining room", () => {
  const plan = improved({ addConstraints: [{ type: "relative", subject: "kitchen_1", relation: "above", target: "dining_1" }] });
  expectRuleMet(plan);
  expect(centre(byId(plan, "kitchen_1")).y > centre(byId(plan, "dining_1")).y, "the kitchen is not further back");
});

await check(SUITE_2, "adjacency: bedroom 2 next to the kitchen", () => {
  expectRuleMet(improved({ addConstraints: [{ type: "adjacent", subject: "bedroom_2", target: "kitchen_1" }] }));
});

await check(SUITE_2, "edge: bedroom 1 at the back of the house", () => {
  const plan = improved({ addConstraints: [{ type: "edge", subject: "bedroom_1", edge: "back" }] });
  expectRuleMet(plan);
  const back = Math.max(...plan.rooms.map((r) => r.y + r.height));
  const r = byId(plan, "bedroom_1");
  expect(Math.abs(r.y + r.height - back) < 0.1, "bedroom 1 does not reach the back wall");
});

await check(SUITE_2, "compass: kitchen in the south-east (north-facing house)", () => {
  expectRuleMet(improved({ addConstraints: [{ type: "compass", subject: "kitchen_1", direction: "south_east" }] }));
});

await check(SUITE_2, "swap: kitchen and bedroom 2 exchange places", () => {
  const plan = improved({ addConstraints: [{ type: "swap", roomA: "kitchen_1", roomB: "bedroom_2" }] });
  const oldKitchen = centre(byId(base, "kitchen_1"));
  const oldBedroom = centre(byId(base, "bedroom_2"));
  const kitchen = centre(byId(plan, "kitchen_1"));
  const bedroom = centre(byId(plan, "bedroom_2"));
  expect(distance(kitchen, oldBedroom) < distance(kitchen, oldKitchen), "the kitchen did not move to where bedroom 2 was");
  expect(distance(bedroom, oldKitchen) < distance(bedroom, oldBedroom), "bedroom 2 did not move to where the kitchen was");
});

await check(SUITE_2, "resize: 'bigger' kitchen gains area", () => {
  const plan = improved({ resizeRooms: [{ roomId: "kitchen_1", sizePreference: "spacious" }] });
  const before = byId(base, "kitchen_1").area;
  const after = byId(plan, "kitchen_1").area;
  expect(after > before, `kitchen went from ${before} to ${after} sq ft`);
  return `${before} -> ${after} sq ft`;
});

await check(SUITE_2, "resize: exact area (bedroom 2 = 150 sq ft)", () => {
  const area = byId(improved({ resizeRooms: [{ roomId: "bedroom_2", targetAreaSqFt: 150 }] }), "bedroom_2").area;
  expect(Math.abs(area - 150) <= 3, `bedroom 2 is ${area} sq ft`);
  return `${area} sq ft`;
});

await check(SUITE_2, "resize: one axis only (kitchen 2 ft wider)", () => {
  const before = byId(base, "kitchen_1");
  const after = byId(improved({ resizeRooms: [{ roomId: "kitchen_1", widthDeltaFt: 2 }] }), "kitchen_1");
  expect(Math.abs(after.width - (before.width + 2)) <= 0.1, `width went from ${before.width} to ${after.width} ft`);
  return `${before.width} -> ${after.width} ft`;
});

await check(SUITE_2, "resize: exact depth (bedroom 1 = 14 ft deep)", () => {
  const after = byId(improved({ resizeRooms: [{ roomId: "bedroom_1", targetDepthFt: 14 }] }), "bedroom_1");
  expect(Math.abs(after.height - 14) <= 0.1, `depth is ${after.height} ft`);
});

await check(SUITE_2, "resize: stretch the living room to full width", () => {
  const after = byId(improved({ resizeRooms: [{ roomId: "living_room_1", fillToEdge: "width" }] }), "living_room_1");
  const before = byId(base, "living_room_1");
  expect(after.width >= before.width - 0.01, `width shrank from ${before.width} to ${after.width} ft`);
  return `${before.width} -> ${after.width} ft of a 40 ft plot`;
});

await check(SUITE_2, "add: a study appears and the plan stays sound", () => {
  const plan = improved({ addRooms: [{ type: "study" }] });
  expect(plan.rooms.length === base.rooms.length + 1, `room count is ${plan.rooms.length}`);
  byId(plan, "study_1");
});

await check(SUITE_2, "remove: the pooja room and its doors are gone", () => {
  const plan = improved({ removeRoomIds: ["pooja_room_1"] });
  expect(!plan.rooms.some((r) => r.id === "pooja_room_1"), "the pooja room is still drawn");
  expect(!plan.doors.some((d) => d.roomA === "pooja_room_1" || d.roomB === "pooja_room_1"), "a door still leads to the removed room");
});

await check(SUITE_2, "spoken room names resolve ('Bedroom 2', 'pooja room')", () => {
  const plan = improved({ removeRoomIds: ["pooja room"], resizeRooms: [{ roomId: "Bedroom 2", sizePreference: "spacious" }] });
  expect(!plan.rooms.some((r) => r.id === "pooja_room_1"), "'pooja room' was not resolved");
  expect(byId(plan, "bedroom_2").area > byId(base, "bedroom_2").area, "'Bedroom 2' was not resolved");
});

await check(SUITE_2, "door: a requested door is added, then removed", () => {
  // Two rooms that share a wall but have no door between them yet.
  const shareWall = (a: PlacedRoom, b: PlacedRoom) => {
    const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    const touchX = Math.abs(a.x + a.width - b.x) < EPS || Math.abs(b.x + b.width - a.x) < EPS;
    const touchY = Math.abs(a.y + a.height - b.y) < EPS || Math.abs(b.y + b.height - a.y) < EPS;
    return (touchX && overlapY >= 3) || (touchY && overlapX >= 3);
  };
  let pair: [string, string] | undefined;
  for (const a of base.rooms) {
    for (const b of base.rooms) {
      if (!pair && a.id < b.id && shareWall(a, b) && !hasDoor(base, a.id, b.id)) pair = [a.id, b.id];
    }
  }
  expect(pair, "the base plan has no doorless shared wall to test with");
  const withDoor = improved({ addDoors: [{ roomA: pair[0], roomB: pair[1] }] });
  expect(hasDoor(withDoor, pair[0], pair[1]), `no door was added between ${pair[0]} and ${pair[1]}`);
  const removed = improve(BASE_PLOT, withDoor, { removeDoors: [{ roomA: pair[0], roomB: pair[1] }] });
  expect(removed.built, "removing the door changed nothing");
  expectSound(removed.built);
  expect(!hasDoor(removed.built, pair[0], pair[1]), "the door is still there");
  return `${pair[0]} <-> ${pair[1]}`;
});

await check(SUITE_2, "door: adding a door keeps every door that was already there", () => {
  const doorKey = (d: { roomA: string; roomB: string }) => [d.roomA, d.roomB].sort().join(" <-> ");
  const wallBetween = (a: PlacedRoom, b: PlacedRoom) => {
    const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    if ((Math.abs(a.x + a.width - b.x) < EPS || Math.abs(b.x + b.width - a.x) < EPS) && overlapY >= 3) {
      return { orientation: "vertical", from: Math.max(a.y, b.y), to: Math.min(a.y + a.height, b.y + b.height) };
    }
    if ((Math.abs(a.y + a.height - b.y) < EPS || Math.abs(b.y + b.height - a.y) < EPS) && overlapX >= 3) {
      return { orientation: "horizontal", from: Math.max(a.x, b.x), to: Math.min(a.x + a.width, b.x + b.width) };
    }
    return undefined;
  };
  expect(base.doors.length > 1, "the base plan has no interior doors");

  // Every pair of neighbours with a shared wall and no door yet, one request at a time.
  let tried = 0;
  for (const a of base.rooms) {
    for (const b of base.rooms) {
      const wall = wallBetween(a, b);
      if (a.id >= b.id || !wall || hasDoor(base, a.id, b.id)) continue;
      tried++;
      const plan = improved({ addDoors: [{ roomA: a.id, roomB: b.id }] });
      const request = `add a door ${a.id} <-> ${b.id}`;

      for (const before of base.doors) {
        const after = plan.doors.find((d) => d.id === before.id);
        expect(after, `"${request}" removed the door ${doorKey(before)}`);
        expect(after.x === before.x && after.y === before.y && after.width === before.width && after.orientation === before.orientation, `"${request}" moved the door ${doorKey(before)}`);
      }
      expect(plan.doors.length === base.doors.length + 1, `"${request}" took the plan from ${base.doors.length} doors to ${plan.doors.length}`);

      const added = plan.doors.find((d) => doorKey(d) === doorKey({ roomA: a.id, roomB: b.id }));
      expect(added, `"${request}" added no door between them`);
      const start = added.orientation === "vertical" ? added.y : added.x;
      expect(added.orientation === wall.orientation && start >= wall.from - EPS && start + added.width <= wall.to + EPS, `the new door (${added.orientation}, ${start} to ${round(start + added.width)}) is not on the wall ${a.id} and ${b.id} share (${wall.orientation}, ${round(wall.from)} to ${round(wall.to)})`);
      expect(misplacedDoors(plan).length === 0, `doors off their wall: ${misplacedDoors(plan).join("; ")}`);
    }
  }
  expect(tried > 0, "the base plan has no doorless shared wall to test with");

  // Two requests in a row: the first requested door survives the second.
  const pairs: [string, string][] = [];
  for (const a of base.rooms) for (const b of base.rooms) if (a.id < b.id && wallBetween(a, b) && !hasDoor(base, a.id, b.id)) pairs.push([a.id, b.id]);
  if (pairs.length >= 2) {
    const first = improved({ addDoors: [{ roomA: pairs[0]![0], roomB: pairs[0]![1] }] });
    const second = improve(BASE_PLOT, first, { addDoors: [{ roomA: pairs[1]![0], roomB: pairs[1]![1] }] }).built;
    expect(second, "the second door changed nothing");
    expectSound(second);
    expect(second.doors.length === base.doors.length + 2, `two added doors took the plan from ${base.doors.length} doors to ${second.doors.length}`);
    expect(first.doors.every((d) => second.doors.some((n) => n.id === d.id)), "the second request removed a door");
  }
  return `${tried} separate requests on a plan with ${base.doors.length} doors, each ending with ${base.doors.length + 1}`;
});

const SUITE_3 = "3. Guardrails: what must never happen";

await check(SUITE_3, "plot change request is refused whole, even with other edits attached", () => {
  const { applied, built } = improve(BASE_PLOT, base, {
    plotChangeRequested: true,
    addRooms: [{ type: "bedroom", count: 3 }],
    removeRoomIds: ["kitchen_1"],
  });
  expect(applied.plotLocked && !applied.changed && !built, "the patch was applied");
  expect(applied.state === base.state, "the plan state was altered");
});

await check(SUITE_3, "a plan built for a different plot than the locked one is invalid", () => {
  const plan = buildPlan(ft(60, 80), base.state, { lockedPlot: base.plot });
  expect(!plan.validation.isValid, "a larger plot was accepted");
  expect(plan.validation.errors.some((e) => /fixed/i.test(e)), "the error does not say the plot is fixed");
});

await check(SUITE_3, "a room that does not exist changes nothing and says why", () => {
  const { applied } = improve(BASE_PLOT, base, { resizeRooms: [{ roomId: "swimming_pool_1", sizePreference: "spacious" }], removeRoomIds: ["garage_9"] });
  expect(!applied.changed, "the patch was reported as a change");
  expect(applied.notes.length > 0, "no explanation was given");
});

await check(SUITE_3, "a new rule replaces the one it contradicts", () => {
  const first = improved({ addConstraints: [{ type: "relative", subject: "pooja_room_1", relation: "left_of", target: "bedroom_1" }] });
  const second = improve(BASE_PLOT, first, { addConstraints: [{ type: "relative", subject: "pooja_room_1", relation: "right_of", target: "bedroom_1" }] });
  expect(second.built, "the second rule changed nothing");
  const rules = second.built.state.constraints.filter((c) => c.type === "relative" && c.subject === "pooja_room_1" && c.target === "bedroom_1");
  expect(rules.length === 1 && rules[0]!.type === "relative" && rules[0]!.relation === "right_of", `rules kept: ${JSON.stringify(rules)}`);
});

await check(SUITE_3, "overloading the plot is refused or fitted, never drawn broken", () => {
  const { built } = improve(ft(20, 30), generate(ft(20, 30), GENERATION[0]!.reqs), { addRooms: [{ type: "bedroom", count: 8 }] });
  expect(built, "nothing was rebuilt");
  if (!built.validation.isValid) return "refused: does not fit the fixed plot";
  expectSound(built);
  return "fitted at reduced sizes";
});

await check(SUITE_3, "a door-only change moves no room (minimum perturbation)", () => {
  const { built } = improve(BASE_PLOT, base, { removeDoors: [{ roomA: base.doors.find((d) => d.kind === "interior")!.roomA, roomB: base.doors.find((d) => d.kind === "interior")!.roomB }] });
  expect(built, "nothing was rebuilt");
  const moved = built.rooms.filter((r) => {
    const was = byId(base, r.id);
    return Math.abs(r.x - was.x) > EPS || Math.abs(r.y - was.y) > EPS || Math.abs(r.width - was.width) > EPS || Math.abs(r.height - was.height) > EPS;
  });
  expect(moved.length === 0, `rooms moved: ${moved.map((r) => r.id).join(", ")}`);
});

await check(SUITE_3, "every interior door can be removed, and none comes back", () => {
  const interior = base.doors.filter((d) => d.kind === "interior");
  let replaced = 0;
  let sealed = 0;
  for (const door of interior) {
    const { built } = improve(BASE_PLOT, base, { removeDoors: [{ roomA: door.roomA, roomB: door.roomB }] });
    expect(built, `removing ${door.id} changed nothing`);
    expectSound(built, { reachable: false });
    expect(!hasDoor(built, door.roomA, door.roomB), `${door.id} is still drawn after being removed`);
    const cutOff = unreachable(built);
    if (cutOff.length > 0) {
      sealed++;
      expect(built.validation.warnings.some((w) => /no way in|cannot be reached/i.test(w)), `${cutOff.join(", ")} cut off without a warning`);
    } else if (built.doors.length === base.doors.length) {
      replaced++;
    }
    // A later, unrelated change must not bring the door back either.
    const later = improve(BASE_PLOT, built, { resizeRooms: [{ roomId: "living_room_1", sizePreference: "spacious" }] });
    expect(later.built && !hasDoor(later.built, door.roomA, door.roomB), `${door.id} came back on the next change`);
  }
  return `${interior.length} doors removed one at a time: ${replaced} got a door on another wall, ${sealed} left a room with no way in (warned)`;
});

await check(SUITE_3, "a room can be closed off completely, and reopened by asking for a door", () => {
  const touching = (plan: BuiltPlan) => plan.doors.filter((d) => d.kind === "interior" && (d.roomA === "kitchen_1" || d.roomB === "kitchen_1"));
  let current = base;
  const firstDoor = touching(base)[0];
  expect(firstDoor, "the kitchen has no door to begin with");
  for (let round = 0; round < 8 && touching(current).length > 0; round++) {
    const { built } = improve(BASE_PLOT, current, { removeDoors: touching(current).map((d) => ({ roomA: d.roomA, roomB: d.roomB })) });
    expect(built, "removing the kitchen's doors changed nothing");
    current = built;
  }
  expect(touching(current).length === 0, `the kitchen still has ${touching(current).length} door(s)`);
  expectSound(current, { reachable: false });
  expect(current.validation.warnings.some((w) => /Kitchen 1 now has no way in/.test(w)), "no warning that the kitchen has no way in");
  const reopened = improve(BASE_PLOT, current, { addDoors: [{ roomA: firstDoor.roomA, roomB: firstDoor.roomB }] });
  expect(reopened.built && hasDoor(reopened.built, firstDoor.roomA, firstDoor.roomB), "asking for the door again did not bring it back");
  // Only that one door is back: the others the user removed stay removed.
  expectSound(reopened.built, { reachable: false });
  expect(!unreachable(reopened.built).includes("kitchen_1"), "the kitchen is still cut off");
});

await check(SUITE_3, "the main entrance cannot be removed", () => {
  const main = base.doors.find((d) => d.kind === "main_entrance")!;
  const { applied, built } = improve(BASE_PLOT, base, { removeDoors: [{ roomA: main.roomA, roomB: main.roomB }] });
  expect(!applied.changed && !built, "the plan changed");
  expect(applied.notes.length > 0, "no explanation was given");
});

await check(SUITE_3, "a move leaves most other rooms where they were", () => {
  const plan = improved({ addConstraints: [{ type: "relative", subject: "pooja_room_1", relation: "left_of", target: "bedroom_1" }] });
  // Row number (0 = front), not y: rows behind a changed row shift in y without any room changing row.
  const rowOf = (of: BuiltPlan, id: string) => [...new Set(of.rooms.map((r) => r.y))].sort((a, b) => a - b).indexOf(byId(of, id).y);
  const others = plan.rooms.filter((r) => r.id !== "pooja_room_1");
  const sameRow = others.filter((r) => rowOf(plan, r.id) === rowOf(base, r.id)).length;
  expect(sameRow / others.length >= 0.6, `only ${sameRow} of ${others.length} other rooms kept their row`);
  return `${sameRow}/${others.length} other rooms kept their row`;
});

await check(SUITE_3, "ten improvements in a row never produce an unsound plan", () => {
  const steps: Partial<PlanImprovementPatch>[] = [
    { resizeRooms: [{ roomId: "kitchen_1", sizePreference: "spacious" }] },
    { addRooms: [{ type: "study" }] },
    { addConstraints: [{ type: "relative", subject: "study_1", relation: "right_of", target: "bedroom_1" }] },
    { addConstraints: [{ type: "swap", roomA: "kitchen_1", roomB: "dining_1" }] },
    { resizeRooms: [{ roomId: "bedroom_2", widthDeltaFt: 1 }] },
    { removeRoomIds: ["pooja_room_1"] },
    { addRooms: [{ type: "balcony" }] },
    { addConstraints: [{ type: "edge", subject: "balcony_1", edge: "front" }] },
    { resizeRooms: [{ roomId: "living_room_1", fillToEdge: "width" }] },
    { addConstraints: [{ type: "adjacent", subject: "bathroom_2", target: "bedroom_2" }] },
  ];
  let current = base;
  let applied = 0;
  for (const [index, edits] of steps.entries()) {
    const { built } = improve(BASE_PLOT, current, edits);
    if (!built || !built.validation.isValid) continue; // a refused step leaves the plan as it was
    try {
      expectSound(built);
    } catch (err) {
      throw new Error(`step ${index + 1}: ${(err as Error).message}`);
    }
    current = built;
    applied++;
  }
  expect(applied >= 8, `only ${applied} of ${steps.length} steps could be applied`);
  return `${applied}/${steps.length} steps applied`;
});

// ---- 4. Randomised sweep --------------------------------------------------------------------

/** Small seeded PRNG, so the sweep is the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SWEEP_SIZE = 300;
const sweep = { valid: 0, refused: 0, broken: [] as string[], crashed: [] as string[], utilization: [] as number[], millis: [] as number[] };
{
  const random = mulberry32(20261218);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const OPTIONAL = ["dining room", "pooja room", "study", "balcony", "store room", "utility", "parking", "verandah"];
  for (let i = 0; i < SWEEP_SIZE; i++) {
    const plot = ft(between(20, 60), between(30, 90));
    const bedrooms = between(1, 4);
    const rooms = [room("bedroom", bedrooms), room("living room"), room("kitchen"), room("bathroom", between(1, bedrooms))];
    for (const type of OPTIONAL) if (random() < 0.3) rooms.push(room(type));
    const label = `#${i} ${plot.breadth}x${plot.length} ft, ${rooms.map((r) => `${r.count} ${r.type}`).join(", ")}`;
    try {
      const startedAt = performance.now();
      const plan = generate(plot, requirements(rooms));
      sweep.millis.push(performance.now() - startedAt);
      if (!plan.validation.isValid) {
        sweep.refused++;
        continue;
      }
      try {
        expectSound(plan);
        sweep.valid++;
        sweep.utilization.push(plan.validation.utilizationPercent);
      } catch (err) {
        sweep.broken.push(`${label}: ${(err as Error).message}`);
      }
    } catch (err) {
      sweep.crashed.push(`${label}: ${(err as Error).message}`);
    }
  }
}
const SUITE_4 = `4. Randomised sweep: ${SWEEP_SIZE} seeded plot/programme combinations`;
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;

await check(SUITE_4, "the engine never throws", () => {
  expect(sweep.crashed.length === 0, `${sweep.crashed.length} crashed, e.g. ${sweep.crashed[0]}`);
});
await check(SUITE_4, "every plan the validator accepts is geometrically sound and fully reachable", () => {
  expect(sweep.broken.length === 0, `${sweep.broken.length} unsound, e.g. ${sweep.broken[0]}`);
  return `${sweep.valid} accepted, ${sweep.refused} refused as not fitting`;
});
await check(SUITE_4, "at least 90% of programmes get a plan", () => {
  const rate = sweep.valid / SWEEP_SIZE;
  expect(rate >= 0.9, `only ${Math.round(rate * 1000) / 10}% produced a plan`);
  return `${Math.round(rate * 1000) / 10}%`;
});
await check(SUITE_4, "mean plot utilisation is at least 70%", () => {
  const average = mean(sweep.utilization);
  expect(average >= 70, `mean utilisation is ${average.toFixed(1)}%`);
  return `mean ${average.toFixed(1)}%, lowest ${Math.min(...sweep.utilization).toFixed(1)}%`;
});
await check(SUITE_4, "a plan is generated in under 2 s at the 95th percentile", () => {
  const p95 = percentile(sweep.millis, 0.95);
  expect(p95 < 2000, `p95 is ${p95.toFixed(0)} ms`);
  return `median ${percentile(sweep.millis, 0.5).toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, max ${Math.max(...sweep.millis).toFixed(0)} ms`;
});

// ---- 5. Per-room depths ---------------------------------------------------------------------

const SUITE_5 = "5. Per-room depths: a row has no shared height";
const STAGGER_PLOT = ft(40, 30);

/**
 * The reported layout on a 40 x 30 ft plot: a living room across the front, then Bedroom 1,
 * Bedroom 2 and Kitchen 1 in a row, then Bathroom 1 (13.9 x 5.2 ft) alone in the back row, above
 * Bedroom 1. The 26.1 x 5.2 ft strip beside the bathroom is behind Bedroom 2 and Kitchen 1.
 * Sides are pinned the way a resize instruction pins them; the depths of Bedroom 2 and Kitchen 1
 * are left free.
 */
function staggered(): BuiltPlan {
  const initial = initialPlanState(requirements([room("living room"), room("bedroom", 2), room("kitchen"), room("bathroom")]));
  const sizes: Record<string, { targetWidthFt?: number; targetDepthFt?: number }> = {
    living_room_1: { targetWidthFt: 40, targetDepthFt: 12.8 },
    bedroom_1: { targetWidthFt: 13.9, targetDepthFt: 12 },
    bedroom_2: { targetWidthFt: 13.9 },
    kitchen_1: { targetWidthFt: 12.2 },
    bathroom_1: { targetWidthFt: 13.9, targetDepthFt: 5.2 },
  };
  const order = Object.keys(sizes);
  const rooms = order.map((id) => {
    const spec = initial.state.rooms.find((r) => r.id === id);
    expect(spec, `room ${id} was not created`);
    return { ...spec, ...sizes[id] };
  });
  // "Put the bathroom behind bedroom 1": the rule that leaves it alone in the back row.
  const constraints = [{ type: "relative" as const, subject: "bathroom_1", relation: "above" as const, target: "bedroom_1" }];
  return buildPlan(STAGGER_PLOT, { ...initial.state, rooms, constraints }, { lockedPlot: plotToFeet(STAGGER_PLOT) });
}

const near = (a: number, b: number, tolerance = 0.05) => Math.abs(a - b) <= tolerance;
const shape = (r: PlacedRoom) => `${r.width} x ${r.height} ft at (${r.x}, ${r.y})`;

await check(SUITE_5, "40x30: Bedroom 2 and Kitchen 1 grow into the strip beside Bathroom 1", () => {
  const plan = staggered();
  expectSound(plan);
  const bath = byId(plan, "bathroom_1");
  const bed1 = byId(plan, "bedroom_1");
  const bed2 = byId(plan, "bedroom_2");
  const kitchen = byId(plan, "kitchen_1");
  // The set-up is the reported one: the bathroom alone at the back, above Bedroom 1.
  expect(near(bath.width, 13.9) && near(bath.height, 5.2), `bathroom 1 is ${shape(bath)}`);
  expect(near(bath.x, bed1.x) && near(bath.y, bed1.y + bed1.height), `bathroom 1 is not above bedroom 1: ${shape(bath)}`);
  expect(near(bed1.height, 12), `bedroom 1 is ${shape(bed1)}`);
  expect(near(bath.y + bath.height, 30), `bathroom 1 does not reach the back of the plot: ${shape(bath)}`);
  // The fix: the two rooms beside it are no longer held at Bedroom 1's depth.
  expect(near(bed2.height, 17.2), `bedroom 2 is ${shape(bed2)}, expected 17.2 ft deep`);
  expect(near(kitchen.height, 17.2), `kitchen 1 is ${shape(kitchen)}, expected 17.2 ft deep`);
  expect(near(bed2.y, bed1.y) && near(kitchen.y, bed1.y), "the row no longer shares a front edge");
  expect(near(bed2.width, 13.9) && near(kitchen.width, 12.2), "a pinned width changed");
  expect(plan.validation.utilizationPercent >= 99.5, `only ${plan.validation.utilizationPercent}% of the plot is used`);
  return `bedroom 2 ${bed2.width} x ${bed2.height}, kitchen 1 ${kitchen.width} x ${kitchen.height}, ${plan.validation.utilizationPercent}% used`;
});

await check(SUITE_5, "40x30: doors on the staggered walls stay inside both rooms' walls", () => {
  const plan = staggered();
  expect(misplacedDoors(plan).length === 0, `doors off their wall: ${misplacedDoors(plan).join("; ")}`);
  // Bedroom 2 now runs up beside the bathroom: a door between them must sit on the 5.2 ft they share.
  const { built } = improve(STAGGER_PLOT, plan, { addDoors: [{ roomA: "bedroom_2", roomB: "bathroom_1" }] });
  expect(built, "no plan was rebuilt");
  expectSound(built);
  const door = built.doors.find((d) => [d.roomA, d.roomB].includes("bedroom_2") && [d.roomA, d.roomB].includes("bathroom_1"));
  expect(door, "the door between bedroom 2 and bathroom 1 was not added");
  const bath = byId(built, "bathroom_1");
  expect(door.orientation === "vertical" && door.y >= bath.y - EPS && door.y + door.width <= bath.y + bath.height + EPS, `the door spans y ${door.y} to ${door.y + door.width}, the bathroom ${bath.y} to ${bath.y + bath.height}`);
  return `door at y ${door.y} to ${round(door.y + door.width)}, bathroom wall ${bath.y} to ${round(bath.y + bath.height)}`;
});

await check(SUITE_5, "resize: a room made deeper than its row does not push the row behind out of the plot", () => {
  const plan = staggered();
  const { applied, built } = improve(STAGGER_PLOT, plan, { resizeRooms: [{ roomId: "kitchen_1", targetDepthFt: 15 }] });
  expect(applied.changed && built, `the resize was not applied (${applied.notes.join(" ")})`);
  expectSound(built);
  const kitchen = byId(built, "kitchen_1");
  const bath = byId(built, "bathroom_1");
  const bed2 = byId(built, "bedroom_2");
  expect(near(kitchen.height, 15), `kitchen 1 is ${shape(kitchen)}, expected 15 ft deep`);
  expect(near(bath.height, 5.2) && near(bath.y, 24.8), `bathroom 1 moved or changed: ${shape(bath)}`);
  expect(near(bed2.height, 17.2), `bedroom 2 is ${shape(bed2)}`);
  for (const id of ["living_room_1", "bedroom_1", "bedroom_2", "bathroom_1"]) {
    expect(near(byId(built, id).x, byId(plan, id).x) && near(byId(built, id).y, byId(plan, id).y), `${id} moved`);
  }
  return `kitchen 1 ${shape(kitchen)}`;
});

await check(SUITE_5, "resize: 'fill the empty space' in depth stops at the room behind, not at the row", () => {
  const plan = staggered();
  const { built } = improve(STAGGER_PLOT, plan, { resizeRooms: [{ roomId: "bedroom_1", fillToEdge: "depth" }] });
  expect(built, "no plan was rebuilt");
  expectSound(built);
  const bed1 = byId(built, "bedroom_1");
  const bath = byId(built, "bathroom_1");
  expect(bed1.y + bed1.height <= bath.y + EPS, `bedroom 1 (${shape(bed1)}) runs into bathroom 1 (${shape(bath)})`);
  expect(near(bath.height, 5.2), `bathroom 1 is ${shape(bath)}`);
});

await check(SUITE_5, "a room grows forward into space in front of it, and later versions keep its row", () => {
  const initial = initialPlanState(requirements([room("living room"), room("bathroom"), room("bedroom"), room("kitchen")]));
  const sizes: Record<string, { targetWidthFt?: number; targetDepthFt?: number }> = {
    living_room_1: { targetWidthFt: 30, targetDepthFt: 15 },
    bathroom_1: { targetWidthFt: 10, targetDepthFt: 6 },
    bedroom_1: { targetWidthFt: 30 },
    kitchen_1: { targetWidthFt: 10 },
  };
  const rooms = Object.keys(sizes).map((id) => ({ ...initial.state.rooms.find((r) => r.id === id)!, ...sizes[id] }));
  const plan = buildPlan(STAGGER_PLOT, { ...initial.state, rooms }, { lockedPlot: plotToFeet(STAGGER_PLOT) });
  expectSound(plan);
  const kitchen = byId(plan, "kitchen_1");
  const bedroom = byId(plan, "bedroom_1");
  expect(near(kitchen.y, 6), `kitchen 1 does not start at the back of the bathroom: ${shape(kitchen)}`);
  expect(near(kitchen.y + kitchen.height, 30) && near(bedroom.y, 15), `kitchen ${shape(kitchen)}, bedroom ${shape(bedroom)}`);

  // A change that should move nothing: the kitchen must still be read as the bedroom's row-mate.
  const { built } = improve(STAGGER_PLOT, plan, { addDoors: [{ roomA: "bedroom_1", roomB: "kitchen_1" }] });
  expect(built, "no plan was rebuilt");
  expectSound(built);
  for (const before of plan.rooms) {
    const after = byId(built, before.id);
    expect(near(after.x, before.x) && near(after.y, before.y) && near(after.width, before.width) && near(after.height, before.height), `${before.id} went from ${shape(before)} to ${shape(after)}`);
  }
  return `kitchen 1 ${shape(kitchen)}`;
});

await check(SUITE_5, "growth keeps the caps: no room is stretched skinny, and pinned depths never change", () => {
  const worst = { ratio: 0, label: "" };
  for (const scenario of GENERATION) {
    const plan = generate(scenario.plot, scenario.reqs);
    if (!plan.validation.isValid) continue;
    for (const r of plan.rooms) {
      const ratio = Math.max(r.width, r.height) / Math.min(r.width, r.height);
      if (ratio > worst.ratio) Object.assign(worst, { ratio, label: `${r.label} in "${scenario.name}" (${shape(r)})` });
    }
  }
  expect(worst.ratio <= 4.05, `${worst.label} is ${worst.ratio.toFixed(2)} times longer than wide`);
  const pinned = staggered();
  expect(near(byId(pinned, "living_room_1").height, 12.8) && near(byId(pinned, "bedroom_1").height, 12), "a pinned depth changed");
  return `most elongated: ${worst.ratio.toFixed(2)} : 1, ${worst.label}`;
});

report("ArchitectAI engine evals (deterministic)");
