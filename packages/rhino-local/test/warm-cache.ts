/**
 * Fetches the jar and compiles the runner before any test starts, so that a cold cache, or a download that had to be
 * tried again, spends no test's time limit. The child processes some tests start read the same cache.
 */
import { cacheDir, ensureRhinoJar, ensureRunnerClasses } from "../src/jvm.ts";

export default async function warmCache(): Promise<void> {
  const cache = cacheDir();
  try {
    await ensureRunnerClasses(await ensureRhinoJar(cache), { cache });
  } catch (error) {
    // The tests that need a JVM fail with the reason; the others can still run.
    console.warn(`rhino-local: the runner could not be prepared before the tests: ${error instanceof Error ? error.message : String(error)}`);
  }
}
