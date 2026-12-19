/** Minimal eval harness: named cases grouped into suites, a pass/fail table, a non-zero exit on failure. */

export interface CaseResult {
  suite: string;
  name: string;
  passed: boolean;
  /** Not run, because what it needs (Redis, Storage...) is not configured. Counted apart from passes. */
  skipped?: boolean;
  /** Why it failed or was skipped, or a short measurement worth showing when it passed. */
  detail: string;
}

const results: CaseResult[] = [];

/** Thrown by `expect` so a failed case reports its reason instead of a stack trace. */
class Failure extends Error {}

export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Failure(message);
}

/** Runs one case. `work` may return a short note (a measurement) that is shown beside a pass. */
export async function check(suite: string, name: string, work: () => string | void | Promise<string | void>): Promise<void> {
  try {
    const note = await work();
    results.push({ suite, name, passed: true, detail: note ?? "" });
  } catch (err) {
    const detail = err instanceof Failure ? err.message : `threw ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
    results.push({ suite, name, passed: false, detail });
  }
}

/** Records a case that could not be run, with the reason. It neither passes nor fails. */
export function skip(suite: string, name: string, reason: string): void {
  results.push({ suite, name, passed: true, skipped: true, detail: reason });
}

/** Prints every case and a per-suite summary, then sets the exit code. */
export function report(title: string): void {
  console.log(`\n${title}\n${"=".repeat(title.length)}`);
  const suites = [...new Set(results.map((r) => r.suite))];
  for (const suite of suites) {
    const cases = results.filter((r) => r.suite === suite);
    const ran = cases.filter((c) => !c.skipped);
    console.log(`\n${suite}  (${ran.filter((c) => c.passed).length}/${ran.length})`);
    for (const c of cases) {
      console.log(`  ${c.skipped ? "SKIP" : c.passed ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  -- ${c.detail}` : ""}`);
    }
  }
  const ran = results.filter((r) => !r.skipped);
  const passed = ran.filter((r) => r.passed).length;
  const skipped = results.length - ran.length;
  console.log(
    `\nTOTAL ${passed}/${ran.length} passed (${ran.length ? Math.round((passed / ran.length) * 1000) / 10 : 0}%)${skipped ? `, ${skipped} skipped` : ""}\n`,
  );
  process.exitCode = passed === ran.length ? 0 : 1;
}
