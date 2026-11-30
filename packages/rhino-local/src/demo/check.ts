/**
 * Validation for the demo's JSON input files: every problem is collected with
 * its path in the file, so one refusal lists them all.
 */
export class Check {
  readonly problems: string[] = [];
  bad(path: string, message: string): void {
    this.problems.push(`${path}: ${message}`);
  }
  object(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.bad(path, "must be an object");
      return undefined;
    }
    const rec = value as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!allowed.includes(key)) this.bad(`${path}.${key}`, `unknown field (allowed: ${allowed.join(", ")})`);
    }
    return rec;
  }
  array(value: unknown, path: string, min = 0): unknown[] | undefined {
    if (!Array.isArray(value)) {
      this.bad(path, "must be an array");
      return undefined;
    }
    if (value.length < min) this.bad(path, `must have at least ${min} item${min === 1 ? "" : "s"}`);
    return value;
  }
  number(value: unknown, path: string, lo: number, hi: number): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value) || value < lo || value > hi) {
      this.bad(path, `must be a number from ${lo} to ${hi}`);
      return undefined;
    }
    return value;
  }
  string(value: unknown, path: string): string | undefined {
    if (typeof value !== "string" || value === "") {
      this.bad(path, "must be a non-empty string");
      return undefined;
    }
    return value;
  }
}
