import type { Plot } from "../schemas/plan.schema.js";
import { DEFAULT_FACING } from "./constraints.js";
import { planDoors, type Door, type DoorOptions } from "./doors.js";
import { plotToFeet, sizeRooms } from "./sizing.js";
import { solveLayout } from "./solver.js";
import { applySwaps } from "./swap.js";
import type { PlacedRoom, PlanPlot, PlanState, SizedRoom, ValidationResult } from "./types.js";
import { validateLayout } from "./validator.js";

export interface BuiltPlan {
  plot: PlanPlot;
  rooms: PlacedRoom[];
  /** Door openings for `rooms`: one main entrance plus the interior doors. */
  doors: Door[];
  /**
   * The state the plan was built from: `rooms` re-ordered to the packing order the solver chose,
   * and without any rule a swap made impossible.
   */
  state: PlanState;
  validation: ValidationResult;
}

export interface BuildOptions {
  /** Warnings collected before the build (requirement expansion, patch application). */
  warnings?: readonly string[];
  /**
   * The layout the user is currently looking at. Pass it when changing an existing plan: the
   * solver then keeps rooms where they were unless a rule requires them to move.
   */
  previousRooms?: readonly PlacedRoom[];
  /** Pairs of rooms to exchange places (needs `previousRooms`). */
  swaps?: readonly (readonly [string, string])[];
  /**
   * Stretch rooms to use the whole plot instead of leaving gaps beside and behind rows
   * (default true). If doing so would cost a rule or make the plan invalid, the plan is built
   * without it.
   */
  maximizePlotArea?: boolean;
  /**
   * Dimensions (feet) the plot is locked to, normally those of the version being changed. The
   * plan is invalid if `plot` does not convert to exactly these.
   */
  lockedPlot?: { width: number; height: number };
}

/**
 * The whole deterministic pipeline: sizing -> (swaps) -> layout + solver -> validator.
 * No LLM is involved here; the same inputs always produce the same plan.
 */
export function buildPlan(plot: Plot, initialState: PlanState, options: BuildOptions = {}): BuiltPlan {
  const plotFt = plotToFeet(plot);
  const warnings: string[] = [...(options.warnings ?? [])];
  const maximizePlotArea = options.maximizePlotArea ?? true;
  let state = initialState;

  const sized = sizeRooms(state.rooms, plotFt);
  warnings.push(...sized.warnings);

  const facing = state.facingDirection ?? DEFAULT_FACING;

  // Swaps are carried out on the previous drawing before solving, so the solver starts from the
  // swapped picture instead of having to be persuaded to produce it.
  let previousRooms = options.previousRooms;
  let swapPartners: ReadonlyMap<string, string> | undefined;
  if (previousRooms && previousRooms.length > 0 && options.swaps && options.swaps.length > 0) {
    const swapped = applySwaps({
      plot: plotFt,
      state,
      sizedRooms: sized.rooms,
      previousRooms,
      swaps: options.swaps,
      facing,
      maximizePlotArea,
    });
    previousRooms = swapped.seed;
    swapPartners = swapped.partners;
    state = swapped.state;
    warnings.push(...swapped.notes);
  }

  if (!state.facingDirection && state.constraints.some((c) => c.type === "compass")) {
    warnings.push(`The facing direction is unknown, so compass positions assume the house faces ${DEFAULT_FACING}.`);
  }
  if (state.floors > 1) {
    warnings.push(`Only single-floor layouts are supported so far; all rooms were placed on one floor (${state.floors} requested).`);
  }

  const solve = (fill: boolean) => {
    const solved = solveLayout(plotFt, sized.rooms, state.constraints, facing, {
      previousRooms,
      swapPartners,
      maximizePlotArea: fill,
    });
    const validation = validateLayout({ plot: plotFt, rooms: solved.rooms, constraints: state.constraints, facing, warnings: [], lockedPlot: options.lockedPlot ?? plotFt });
    return { solved, validation };
  };

  let { solved, validation } = solve(maximizePlotArea);
  if (maximizePlotArea && (!validation.isValid || validation.unsatisfiedConstraints.length > 0)) {
    // Filling the plot must never cost a rule or validity: fall back to the unstretched plan if it does better.
    const plain = solve(false);
    const plainIsBetter =
      (plain.validation.isValid && !validation.isValid) ||
      (plain.validation.isValid === validation.isValid &&
        plain.validation.unsatisfiedConstraints.length < validation.unsatisfiedConstraints.length);
    if (plainIsBetter) {
      ({ solved, validation } = plain);
      warnings.push("Rooms were not stretched to fill the plot, because that would have broken one of your placement rules.");
    }
  }

  if (!solved.fits) {
    warnings.push("The requested rooms do not fit on this plot on one floor, even at reduced sizes. Remove or shrink some rooms.");
  } else if (solved.scale < 1 && shrinkIsVisible(sized.rooms, solved.rooms, validation.utilizationPercent)) {
    warnings.push(`Rooms were shrunk a further ${Math.round((1 - solved.scale) * 100)}% per side to fit the plot.`);
  }

  // Doors are derived from the final room positions, so they are always in step with the walls.
  const doorPlan = planDoors(solved.rooms, plotFt.width, plotFt.height, doorOptionsFor(state));
  warnings.push(...doorPlan.notes);

  validation = { ...validation, warnings: [...warnings, ...validation.warnings] };

  const byId = new Map(state.rooms.map((room) => [room.id, room]));
  return {
    plot: { ...plotFt, unit: "ft", input: plot },
    rooms: solved.rooms,
    doors: doorPlan.doors,
    state: { ...state, rooms: solved.order.map((id) => byId.get(id)!) },
    validation,
  };
}

/** What the door generator needs to know from the plan state: attachments and the user's door changes. */
export function doorOptionsFor(state: PlanState): DoorOptions {
  const attachedTo: Record<string, string> = {};
  for (const room of state.rooms) {
    if (room.attachedTo) attachedTo[room.id] = room.attachedTo;
  }
  return { attachedTo, addDoors: state.doorChanges?.add, removeDoors: state.doorChanges?.remove };
}

/**
 * The packer may shrink rooms to make everything fit before the fill pass stretches them back
 * out. That is only worth telling the user when it shows in the result: a room ended up smaller
 * than the size it was meant to have, or the plan leaves a good part of the plot unused.
 */
function shrinkIsVisible(requested: readonly SizedRoom[], placed: readonly PlacedRoom[], utilizationPercent: number): boolean {
  if (utilizationPercent < 90) return true;
  const wanted = new Map(requested.map((room) => [room.id, room.width * room.height]));
  return placed.some((room) => room.area < (wanted.get(room.id) ?? 0) * 0.99);
}

export { applyImprovementPatch, PLOT_LOCKED_MESSAGE } from "./patch.js";
export { generateDoors, planDoors } from "./doors.js";
export type { Door, DoorChanges, DoorOptions, DoorPair, DoorRequest } from "./doors.js";
export { plotToFeet } from "./sizing.js";
export { initialPlanState } from "./sizing.js";
export type * from "./types.js";
