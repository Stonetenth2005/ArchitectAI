import type { PersistentConstraint } from "../schemas/improvement.schema.js";
import { describeConstraint, evaluateConstraint, footprintOf } from "./constraints.js";
import type { ConstraintReport, FacingDirection, PlacedRoom, PlotFt, ValidationResult } from "./types.js";

const EPSILON = 0.01;

/**
 * Independent check of a finished layout. It does not trust the solver: it re-tests every room
 * against the plot bounds, every pair of rooms for overlap (axis-aligned boxes), and every
 * constraint against the final coordinates.
 */
export function validateLayout(input: {
  plot: PlotFt;
  rooms: readonly PlacedRoom[];
  constraints: readonly PersistentConstraint[];
  facing: FacingDirection;
  /** Warnings collected earlier in the pipeline (sizing, patch application). */
  warnings?: readonly string[];
  /**
   * The plot this plan is locked to (the session's plot, or the plot of the version being
   * changed). A layout built for any other dimensions is invalid.
   */
  lockedPlot?: Pick<PlotFt, "width" | "height">;
}): ValidationResult {
  const { plot, rooms, constraints, facing } = input;
  const errors: string[] = [];
  const warnings: string[] = [...(input.warnings ?? [])];

  if (![plot.width, plot.height].every((side) => Number.isFinite(side) && side > 0)) {
    errors.push("The plot has invalid dimensions.");
  }
  const locked = input.lockedPlot;
  if (locked && (Math.abs(plot.width - locked.width) > EPSILON || Math.abs(plot.height - locked.height) > EPSILON)) {
    errors.push(
      `The plot is fixed at ${locked.width} x ${locked.height} ft, but this layout was built for ${plot.width} x ${plot.height} ft.`,
    );
  }

  if (rooms.length === 0) errors.push("The plan has no rooms.");

  const seen = new Set<string>();
  for (const room of rooms) {
    if (seen.has(room.id)) errors.push(`Duplicate room id "${room.id}".`);
    seen.add(room.id);

    if (![room.x, room.y, room.width, room.height].every(Number.isFinite) || room.width <= 0 || room.height <= 0) {
      errors.push(`${room.label} has an invalid size or position.`);
      continue;
    }
    const inside =
      room.x >= 0 &&
      room.y >= 0 &&
      room.x + room.width <= plot.width + EPSILON &&
      room.y + room.height <= plot.height + EPSILON;
    if (!inside) errors.push(`${room.label} extends outside the fixed ${plot.width} x ${plot.height} ft plot.`);
  }

  for (let i = 0; i < rooms.length; i++) {
    for (let j = i + 1; j < rooms.length; j++) {
      const a = rooms[i]!;
      const b = rooms[j]!;
      const separated =
        a.x + a.width <= b.x + EPSILON ||
        b.x + b.width <= a.x + EPSILON ||
        a.y + a.height <= b.y + EPSILON ||
        b.y + b.height <= a.y + EPSILON;
      if (!separated) errors.push(`${a.label} overlaps ${b.label}.`);
    }
  }

  const usedArea = rooms.reduce((sum, room) => sum + room.width * room.height, 0);
  const utilizationPercent = plot.areaSqFt > 0 ? Math.round((usedArea / plot.areaSqFt) * 1000) / 10 : 0;

  const byId = new Map(rooms.map((room) => [room.id, room]));
  const ctx = { footprint: footprintOf(rooms), facing };
  const satisfiedConstraints: ConstraintReport[] = [];
  const unsatisfiedConstraints: ConstraintReport[] = [];
  constraints.forEach((constraint, index) => {
    const result = evaluateConstraint(constraint, byId, ctx);
    const report: ConstraintReport = { index, constraint, description: describeConstraint(constraint) };
    if (result.satisfied) {
      satisfiedConstraints.push(report);
    } else {
      unsatisfiedConstraints.push({ ...report, ...(result.reason ? { reason: result.reason } : {}) });
    }
  });

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
    utilizationPercent,
    satisfiedConstraints,
    unsatisfiedConstraints,
  };
}
