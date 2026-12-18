/** Minimal eval harness: named cases grouped into suites, a pass/fail table, a non-zero exit on failure. */

export interface CaseResult {
  suite: string;
  name: string;
  passed: boolean;
  /** Why it failed, or a short measurement worth showing when it passed. */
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

/** Prints every case and a per-suite summary, then sets the exit code. */
export function report(title: string): void {
  console.log(`\n${title}\n${"=".repeat(title.length)}`);
  const suites = [...new Set(results.map((r) => r.suite))];
  for (const suite of suites) {
    const cases = results.filter((r) => r.suite === suite);
    console.log(`\n${suite}  (${cases.filter((c) => c.passed).length}/${cases.length})`);
    for (const c of cases) {
      console.log(`  ${c.passed ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  -- ${c.detail}` : ""}`);
    }
  }
  const passed = results.filter((r) => r.passed).length;
  console.log(`\nTOTAL ${passed}/${results.length} passed (${results.length ? Math.round((passed / results.length) * 1000) / 10 : 0}%)\n`);
  process.exitCode = passed === results.length ? 0 : 1;
}
