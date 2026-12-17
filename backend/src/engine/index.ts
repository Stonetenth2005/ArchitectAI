import type { Plot } from "../schemas/plan.schema.js";
import { DEFAULT_FACING } from "./constraints.js";
import { plotToFeet, sizeRooms } from "./sizing.js";
import { solveLayout } from "./solver.js";
import type { PlacedRoom, PlanPlot, PlanState, ValidationResult } from "./types.js";
import { validateLayout } from "./validator.js";

export interface BuiltPlan {
  plot: PlanPlot;
  rooms: PlacedRoom[];
  /** The input state with `rooms` re-ordered to the packing order the solver chose. */
  state: PlanState;
  validation: ValidationResult;
}

/**
 * The whole deterministic pipeline: sizing -> layout + solver -> validator.
 * No LLM is involved here; the same plot and state always produce the same plan.
 */
export function buildPlan(plot: Plot, state: PlanState, extraWarnings: readonly string[] = []): BuiltPlan {
  const plotFt = plotToFeet(plot);
  const warnings: string[] = [...extraWarnings];

  const sized = sizeRooms(state.rooms, plotFt);
  warnings.push(...sized.warnings);

  const facing = state.facingDirection ?? DEFAULT_FACING;
  if (!state.facingDirection && state.constraints.some((c) => c.type === "compass")) {
    warnings.push(`The facing direction is unknown, so compass positions assume the house faces ${DEFAULT_FACING}.`);
  }
  if (state.floors > 1) {
    warnings.push(`Only single-floor layouts are supported so far; all rooms were placed on one floor (${state.floors} requested).`);
  }

  const solved = solveLayout(plotFt, sized.rooms, state.constraints, facing);
  if (!solved.fits) {
    warnings.push("The requested rooms do not fit on this plot on one floor, even at reduced sizes. Remove or shrink some rooms.");
  } else if (solved.scale < 1) {
    warnings.push(`Rooms were shrunk a further ${Math.round((1 - solved.scale) * 100)}% per side to fit the plot.`);
  }

  const validation = validateLayout({
    plot: plotFt,
    rooms: solved.rooms,
    constraints: state.constraints,
    facing,
    warnings,
  });

  const byId = new Map(state.rooms.map((room) => [room.id, room]));
  return {
    plot: { ...plotFt, unit: "ft", input: plot },
    rooms: solved.rooms,
    state: { ...state, rooms: solved.order.map((id) => byId.get(id)!) },
    validation,
  };
}

export { applyImprovementPatch } from "./patch.js";
export { initialPlanState } from "./sizing.js";
export type * from "./types.js";
