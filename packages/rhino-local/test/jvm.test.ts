import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EXPECTED_ENVIRONMENT,
  RHINO_JAR,
  cacheDir,
  checkEnvironment,
  download,
  ensureRhinoJar,
  ensureRunnerClasses,
  buildPrebuiltClasses,
  laneFromEnv,
  RHINO_JAR_ENV,
  parseEnvironment,
  type RunnerEnvironment,
} from "../src/jvm.ts";
import { javaSourceDir } from "../src/paths.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), "rhino-local-jvm-test-"));
  tempDirs.push(path);
  return path;
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("JVM configuration", () => {
  it.each([undefined, "", "host"])("selects host for %s", (lane) => {
    expect(laneFromEnv({ AIC_SCRIPT_TESTER_JVM: lane })).toBe("host");
  });

  it.each(["container", "both"] as const)("selects %s", (lane) => {
    expect(laneFromEnv({ AIC_SCRIPT_TESTER_JVM: lane })).toBe(lane);
  });

  it("rejects an unknown lane", () => {
    expect(() => laneFromEnv({ AIC_SCRIPT_TESTER_JVM: "docker" })).toThrow("AIC_SCRIPT_TESTER_JVM");
  });

  it("requires JSON environment data in the ready line", () => {
    expect(() => parseEnvironment("rhino-local-runner ready")).toThrow("rhino-local cache");
  });

  it("parses the runner environment", () => {
    const expected: RunnerEnvironment = {
      ...EXPECTED_ENVIRONMENT,
      javaVersion: "25.0.4+7",
      javaVendorVersion: "Temurin-25.0.4+7",
    };
    expect(parseEnvironment(`noise rhino-local-runner ready ${JSON.stringify(expected)}`)).toEqual(
      expected
    );
  });

  it("accepts an exact environment match", () => {
    const environment: RunnerEnvironment = {
      ...EXPECTED_ENVIRONMENT,
      javaVersion: "25.0.4+7",
      javaVendorVersion: "Temurin-25.0.4+7",
    };
    expect(() => checkEnvironment(environment, "host")).not.toThrow();
  });

  it.each(Object.keys(EXPECTED_ENVIRONMENT) as Array<keyof typeof EXPECTED_ENVIRONMENT>)(
    "reports an incorrect %s",
    (field) => {
      const environment: RunnerEnvironment = {
        ...EXPECTED_ENVIRONMENT,
        javaVersion: "25.0.4+7",
        javaVendorVersion: "Temurin-25.0.4+7",
      };
      Object.assign(environment, { [field]: field === "javaFeature" ? 24 : "wrong" });
      expect(() => checkEnvironment(environment, "container")).toThrow(field);
    }
  );

  it("points a host with the wrong Java feature at AIC_SCRIPT_TESTER_JAVA_HOME", () => {
    const environment: RunnerEnvironment = {
      ...EXPECTED_ENVIRONMENT,
      javaFeature: 24,
      javaVersion: "24",
      javaVendorVersion: "Temurin-24",
    };
    expect(() => checkEnvironment(environment, "host")).toThrow("AIC_SCRIPT_TESTER_JAVA_HOME");
  });
});

describe("download", () => {
  /** Answers each request with the next status, repeating the last. */
  async function against(statuses: readonly number[], retryMs: readonly number[]) {
    let requests = 0;
    const server = createServer((_request, response) => {
      response.statusCode = statuses[Math.min(requests, statuses.length - 1)]!;
      requests += 1;
      response.end("body");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const result = await download(`http://127.0.0.1:${port}/x.jar`, retryMs).then(
        (bytes) => new TextDecoder().decode(bytes),
        (error: Error) => error.message.replace(/^.* returned /, "returned ")
      );
      return { result, requests };
    } finally {
      server.close();
    }
  }

  it.each([
    { name: "a success needs one request", statuses: [200], result: "body", requests: 1 },
    { name: "a 429 is tried again", statuses: [429, 200], result: "body", requests: 2 },
    { name: "a 5xx is tried again", statuses: [503, 500, 200], result: "body", requests: 3 },
    { name: "a 404 is final", statuses: [404, 200], result: "returned 404", requests: 1 },
    { name: "the retries run out", statuses: [429], result: "returned 429", requests: 3 },
  ])("$name", async ({ statuses, result, requests }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await against(statuses, [1, 1])).toEqual({ result, requests });
      expect(warn.mock.calls.map(([line]) => /returned (\d+); trying/.exec(String(line))?.[1])).toEqual(
        Array.from({ length: requests - 1 }, (_, n) => String(statuses[Math.min(n, statuses.length - 1)]))
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("waits 1, 4 and 8 s unless told otherwise, says so, and ignores a body that will not cancel", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const at: number[] = [];
    const start = Date.now();
    vi.stubGlobal("fetch", async () => {
      at.push((Date.now() - start) / 1000);
      const cancel = (): never => {
        throw new Error("already errored");
      };
      return new Response(new ReadableStream({ cancel }), { status: 429 });
    });
    try {
      const failed = expect(download("https://jars.example.com/x.jar")).rejects.toThrow("returned 429");
      await vi.runAllTimersAsync();
      await failed;
      expect(at).toEqual([0, 1, 5, 13]);
      expect(warn.mock.calls.map(([line]) => /trying again in (.*)$/.exec(String(line))?.[1])).toEqual(["1 s", "4 s", "8 s"]);
    } finally {
      vi.unstubAllGlobals();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

// A cold fetch or a javac compile on a loaded CI runner outlasts the 5 s default.
describe("ensureRhinoJar", { timeout: 60_000 }, () => {
  // The real jar, from the real cache (downloading it on a cold one), so the
  // "good" payload is the verified artefact and not a copy of the check.
  let goodJar: Buffer;
  beforeAll(async () => {
    goodJar = readFileSync(await ensureRhinoJar(cacheDir()));
  }, 120_000);

  it("uses a valid cached jar without fetching", async () => {
    const cache = tempDir();
    const path = join(cache, "jars", RHINO_JAR.fileName);
    mkdirSync(join(cache, "jars"), { recursive: true });
    writeFileSync(path, goodJar);
    const fetcher = async (): Promise<Uint8Array> => {
      throw new Error("fetcher should not run");
    };
    expect(await ensureRhinoJar(cache, fetcher)).toBe(path);
  });

  it("fetches, verifies, and writes a missing jar", async () => {
    const cache = tempDir();
    let calls = 0;
    const path = await ensureRhinoJar(cache, async (url) => {
      calls += 1;
      expect(url).toBe(RHINO_JAR.url);
      return new Uint8Array(goodJar);
    });
    expect(calls).toBe(1);
    expect(readFileSync(path)).toEqual(goodJar);
  });

  it("rejects wrong fetched bytes and leaves no jar behind", async () => {
    const cache = tempDir();
    await expect(ensureRhinoJar(cache, async () => new Uint8Array([1, 2, 3]))).rejects.toThrow(
      "is not the Rhino this harness pins"
    );
    expect(() => readdirSync(join(cache, "jars"))).toThrow();
  });

  it("uses a verified AIC_SCRIPT_TESTER_RHINO_JAR in place, without the cache or a fetch", async () => {
    const cache = tempDir();
    const path = join(tempDir(), "offline.jar");
    writeFileSync(path, goodJar);
    const fetcher = async (): Promise<Uint8Array> => {
      throw new Error("fetcher should not run");
    };
    expect(await ensureRhinoJar(cache, fetcher, { [RHINO_JAR_ENV]: path })).toBe(path);
    expect(existsSync(join(cache, "jars"))).toBe(false);
  });

  it("refuses a AIC_SCRIPT_TESTER_RHINO_JAR that is not the pinned Rhino, or is missing", async () => {
    const path = join(tempDir(), "other.jar");
    writeFileSync(path, "not rhino");
    const fetcher = async (): Promise<Uint8Array> => new Uint8Array(goodJar);
    await expect(ensureRhinoJar(tempDir(), fetcher, { [RHINO_JAR_ENV]: path })).rejects.toThrow(
      /AIC_SCRIPT_TESTER_RHINO_JAR=.* is not the Rhino this harness pins/
    );
    await expect(
      ensureRhinoJar(tempDir(), fetcher, { [RHINO_JAR_ENV]: join(tempDir(), "absent.jar") })
    ).rejects.toThrow(/cannot be read/);
  });

  it("replaces a corrupted cached jar", async () => {
    const cache = tempDir();
    const dir = join(cache, "jars");
    mkdirSync(dir);
    const path = join(dir, RHINO_JAR.fileName);
    writeFileSync(path, "corrupt");
    let calls = 0;
    await ensureRhinoJar(cache, async () => {
      calls += 1;
      return new Uint8Array(goodJar);
    });
    expect(calls).toBe(1);
    expect(readFileSync(path)).toEqual(goodJar);
  });
});

// A cold fetch or a javac compile on a loaded CI runner outlasts the 5 s default.
describe("ensureRunnerClasses", { timeout: 60_000 }, () => {
  let jar: string;
  beforeAll(async () => {
    jar = await ensureRhinoJar(cacheDir());
  }, 120_000);

  // `prebuilt` points nowhere, so a `dist/classes` left by `npm run build`
  // cannot stand in for the compile these tests are about.
  function copySources(): { cache: string; sources: string; prebuilt: string } {
    const root = tempDir();
    const sources = join(root, "sources");
    mkdirSync(sources);
    cpSync(javaSourceDir, sources, {
      recursive: true,
      filter: (source) => source.endsWith(".java") || source === javaSourceDir,
    });
    return { cache: join(root, "cache"), sources, prebuilt: join(root, "no-prebuilt") };
  }

  it("reuses the compiled directory on the second call", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    const marker = join(first, ".complete");
    const modified = statSync(marker).mtimeMs;
    const second = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(second).toBe(first);
    expect(statSync(marker).mtimeMs).toBe(modified);
  });

  it("recompiles when a compiled class is deleted", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    const classFile = readdirSync(first).find((file) => file.endsWith(".class"));
    expect(classFile).toBeDefined();
    if (!classFile) throw new Error("expected a compiled class");
    rmSync(join(first, classFile));
    const second = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(readdirSync(second)).toContain(classFile);
  });

  it("recompiles when a compiled class is altered", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    const classFile = readdirSync(first).find((file) => file.endsWith(".class"));
    expect(classFile).toBeDefined();
    if (!classFile) throw new Error("expected a compiled class");
    writeFileSync(join(first, classFile), "corrupt class payload");
    const second = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(second).not.toBe(first);
    expect(readFileSync(join(second, classFile))).not.toEqual(Buffer.from("corrupt class payload"));
  });

  it("rejects an extra stray class file", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    writeFileSync(join(first, "Stray.class"), "stray");
    const second = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(second).not.toBe(first);
    expect(readdirSync(second)).not.toContain("Stray.class");
  });

  it("uses a different directory when a source changes", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    const javaFile = join(sources, "Runner.java");
    writeFileSync(javaFile, `${readFileSync(javaFile, "utf8")}\n// source digest change\n`);
    const second = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(second).not.toBe(first);
  });

  it("gives concurrent cold calls valid directories and leaves no scratch", async () => {
    const { cache, sources, prebuilt } = copySources();
    const results = await Promise.all(
      Array.from({ length: 2 }, () => ensureRunnerClasses(jar, { cache, sources, prebuilt }))
    );
    for (const dir of results) {
      expect(readdirSync(dir)).toContain(".complete");
    }
    expect(readdirSync(join(cache, "classes")).filter((name) => name.startsWith("."))).toEqual(
      []
    );
    // Once published, every later call settles on one directory.
    const later = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(await ensureRunnerClasses(jar, { cache, sources, prebuilt })).toBe(later);
  });

  // The interleaving that a shared directory name allowed: one worker judged
  // the damaged directory invalid, another repaired it and returned the path,
  // then the first moved the repaired one away from under it.
  it("never removes a directory another concurrent repair returned", async () => {
    const { cache, sources, prebuilt } = copySources();
    const first = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    const classFile = readdirSync(first).find((file) => file.endsWith(".class"));
    if (!classFile) throw new Error("expected a compiled class");
    writeFileSync(join(first, classFile), "corrupt class payload");
    const results = await Promise.all(
      Array.from({ length: 4 }, () => ensureRunnerClasses(jar, { cache, sources, prebuilt }))
    );
    for (const dir of results) {
      expect(existsSync(join(dir, classFile)), dir).toBe(true);
      expect(readFileSync(join(dir, classFile))).not.toEqual(
        Buffer.from("corrupt class payload")
      );
    }
  });

  // A consumer's install has `java` and may have no `javac`: a bogus javac
  // proves the prebuilt classes were used and nothing was compiled.
  const noJavac = "/nonexistent/rhino-local/javac";

  it("uses shipped classes whose manifest matches, without a javac", async () => {
    const { cache, sources, prebuilt } = copySources();
    expect(await buildPrebuiltClasses({ out: prebuilt, sources })).toBe(prebuilt);
    expect(await ensureRunnerClasses(jar, { cache, sources, prebuilt, javac: noJavac })).toBe(
      prebuilt
    );
    expect(existsSync(join(cache, "classes"))).toBe(false);
  });

  it("does not use shipped classes built from other sources", async () => {
    const { cache, sources, prebuilt } = copySources();
    await buildPrebuiltClasses({ out: prebuilt, sources });
    const javaFile = join(sources, "Runner.java");
    writeFileSync(javaFile, `${readFileSync(javaFile, "utf8")}\n// edited after the build\n`);
    await expect(
      ensureRunnerClasses(jar, { cache, sources, prebuilt, javac: noJavac })
    ).rejects.toThrow(/no prebuilt classes for these sources/);
    const compiled = await ensureRunnerClasses(jar, { cache, sources, prebuilt });
    expect(compiled).not.toBe(prebuilt);
  });

  it("does not use a shipped class that was altered", async () => {
    const { cache, sources, prebuilt } = copySources();
    await buildPrebuiltClasses({ out: prebuilt, sources });
    const classFile = readdirSync(prebuilt).find((file) => file.endsWith(".class"));
    if (!classFile) throw new Error("expected a compiled class");
    writeFileSync(join(prebuilt, classFile), "corrupt class payload");
    await expect(
      ensureRunnerClasses(jar, { cache, sources, prebuilt, javac: noJavac })
    ).rejects.toThrow(/no prebuilt classes for these sources/);
  });

  it("replaces an earlier build and leaves no scratch beside it", async () => {
    const { sources, prebuilt } = copySources();
    await buildPrebuiltClasses({ out: prebuilt, sources });
    writeFileSync(join(prebuilt, "Stray.class"), "stray");
    await buildPrebuiltClasses({ out: prebuilt, sources });
    expect(readdirSync(prebuilt)).not.toContain("Stray.class");
    expect(readdirSync(join(prebuilt, "..")).filter((name) => name.includes("."))).toEqual([]);
  });
});

