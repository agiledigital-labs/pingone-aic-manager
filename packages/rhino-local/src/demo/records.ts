/**
 * Record builders: the envelope and payloads as docs/api/08-logs.md measured
 * them. Anything a tenant was not measured giving is listed in the README's
 * "Demo driver" section under "Unmeasured".
 */
import type { LogRecord, LogSource } from "../logs/record.ts";
import { formatRfc3339Ns } from "../logs/time.ts";

export type Payload = Record<string, unknown>;

/** Millisecond ISO timestamp, as the payload's own `timestamp` is written. */
export function isoMillis(ns: bigint): string {
  return new Date(Number(ns / 1_000_000n)).toISOString();
}

export function envelope(source: LogSource, ns: bigint, payload: Payload | string): LogRecord {
  return {
    source,
    timestamp: formatRfc3339Ns(ns),
    type: typeof payload === "string" ? "text/plain" : "application/json",
    payload,
  };
}

export type Where = {
  /** `https://host` or empty; the tenant records the URL as sent. */
  readonly origin: string;
  readonly path: string;
  readonly method: string;
  readonly query: Readonly<Record<string, string>>;
  readonly ip: string;
  readonly userAgent: string;
};

export function httpRequest(w: Where): Payload {
  return {
    headers: {
      "user-agent": [w.userAgent],
      "x-forwarded-for": [w.ip],
      "x-real-ip": [w.ip],
      "x-forwarded-proto": ["https"],
    },
    method: w.method,
    path: `${w.origin}${w.path}`,
    queryParameters: Object.fromEntries(Object.entries(w.query).map(([k, v]) => [k, [v]])),
    secure: true,
  };
}

export type AmAccess = {
  readonly ns: bigint;
  readonly id: string;
  readonly tracking: string;
  readonly transactionId: string;
  readonly component: string;
  readonly realm: string;
  readonly where: Where;
  readonly userId?: string;
};

/** `AM-ACCESS-ATTEMPT`: no `response`. Measured shape (docs/api/08-logs.md, 2026-11-25). */
export function amAccessAttempt(a: AmAccess): LogRecord {
  return envelope("am-access", a.ns, {
    _id: a.id,
    client: { ip: a.where.ip },
    component: a.component,
    eventName: "AM-ACCESS-ATTEMPT",
    http: { request: httpRequest(a.where) },
    level: "INFO",
    realm: a.realm,
    source: "audit",
    timestamp: isoMillis(a.ns),
    topic: "access",
    trackingIds: [a.tracking],
    transactionId: a.transactionId,
    ...(a.userId === undefined ? {} : { userId: a.userId }),
  });
}

export type Response = {
  readonly status: "SUCCESSFUL" | "FAILED";
  readonly statusCode: number;
  readonly elapsedMs: number;
  readonly reason?: string;
};

/** `AM-ACCESS-OUTCOME`. `detail.reason` is measured on the 401 only; other reasons are not. */
export function amAccessOutcome(a: AmAccess, r: Response): LogRecord {
  return envelope("am-access", a.ns, {
    _id: a.id,
    client: { ip: a.where.ip },
    component: a.component,
    eventName: "AM-ACCESS-OUTCOME",
    http: { request: httpRequest(a.where) },
    level: "INFO",
    realm: a.realm,
    response: {
      ...(r.reason === undefined ? {} : { detail: { reason: r.reason } }),
      elapsedTime: Math.max(0, Math.round(r.elapsedMs)),
      elapsedTimeUnits: "MILLISECONDS",
      status: r.status,
      statusCode: String(r.statusCode),
    },
    source: "audit",
    timestamp: isoMillis(a.ns),
    topic: "access",
    trackingIds: [a.tracking],
    transactionId: a.transactionId,
    ...(a.userId === undefined ? {} : { userId: a.userId }),
  });
}

export type IdmAccess = {
  readonly ns: bigint;
  readonly id: string;
  readonly tracking: string;
  readonly transactionId: string;
  readonly where: Where;
  readonly userId: string;
  readonly roles: readonly string[];
};

/**
 * IDM's one `access` event, written when the request finishes. Measured:
 * `eventName: "access"`, no `component`, a bare-uuid `userId`, `roles`,
 * `response.{status,statusCode,elapsedTime}`. The `request.{protocol,operation}`
 * block is carried over from the measured AM CREST shape and is not itself
 * measured for IDM.
 */
export function idmAccess(a: IdmAccess, r: Response): LogRecord {
  return envelope("idm-access", a.ns, {
    _id: a.id,
    client: { ip: a.where.ip },
    eventName: "access",
    http: { request: httpRequest(a.where) },
    level: "INFO",
    request: { operation: a.where.method === "GET" ? "READ" : "ACTION", protocol: "CREST" },
    response: {
      elapsedTime: Math.max(0, Math.round(r.elapsedMs)),
      elapsedTimeUnits: "MILLISECONDS",
      status: r.status,
      statusCode: String(r.statusCode),
    },
    roles: a.roles,
    source: "audit",
    timestamp: isoMillis(a.ns),
    topic: "access",
    trackingIds: [a.tracking],
    transactionId: a.transactionId,
    userId: a.userId,
  });
}

export type CoreLine = {
  readonly source: "am-core" | "idm-core";
  readonly ns: bigint;
  readonly level: string | undefined;
  readonly logger: string | undefined;
  readonly message: string;
  readonly transactionId?: string;
  readonly thread: string;
};

const JUL_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", month: "short", day: "2-digit", year: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hour12: true,
});

function julDate(ns: bigint): string {
  const parts = Object.fromEntries(
    JUL_DATE.formatToParts(new Date(Number(ns / 1_000_000n))).map(({ type, value }) => [type, value]),
  );
  return `${parts["month"]} ${parts["day"]}, ${parts["year"]} ${parts["hour"]}:${parts["minute"]}:${parts["second"]}.${parts["fractionalSecond"]} ${parts["dayPeriod"]}`;
}

/**
 * Allocates three microsecond slots per JUL call. Runtime traffic and planned
 * promotions occupy alternating intervals because a pod's records can be
 * queued before runtime traffic reaches their timestamps.
 */
export class IdmCallClock {
  readonly #offset: bigint;
  readonly #reserved = new Set<bigint>();
  #lastPrune: bigint | undefined;

  constructor(promotion = false) {
    this.#offset = promotion ? 3_000n : 0n;
  }

  reserve(wanted: bigint): bigint {
    const stride = 6_000n;
    const remainder = ((wanted - this.#offset) % stride + stride) % stride;
    let start = wanted + (stride - remainder) % stride;
    while (this.#reserved.has(start)) start += stride;
    this.#reserved.add(start);
    return start;
  }

  /** Forgets slots earlier than any future request, sweeping at most once per virtual second. */
  discardBefore(ns: bigint): void {
    if (this.#lastPrune !== undefined && ns - this.#lastPrune < 1_000_000_000n) return;
    for (const slot of this.#reserved) {
      if (slot < ns) this.#reserved.delete(slot);
    }
    this.#lastPrune = ns;
  }
}

/** Emits one AM JSON record or the JUL header, message and continuation records of an IDM call. */
export function coreRecords(c: CoreLine & { readonly method?: string }, calls?: IdmCallClock): LogRecord[] {
  if (c.source === "idm-core") {
    const ns = calls?.reserve(c.ns) ?? c.ns;
    const logger = c.logger ?? "example.runtime.Script";
    const method = c.method ?? "call";
    const level = ({ WARN: "WARNING", ERROR: "SEVERE", DEBUG: "FINE", TRACE: "FINER" } as Record<string, string>)[c.level ?? ""] ?? c.level ?? "INFO";
    const records = [
      envelope(c.source, ns, `[${c.thread}] ${julDate(ns)} ${logger} ${method}`),
      envelope(c.source, ns + 1_000n, `${level}: ${c.message}`),
    ];
    if (level === "SEVERE") {
      records.push(envelope(c.source, ns + 2_000n,
        `java.lang.IllegalStateException: Synthetic request failure\n\tat ${logger}.${method}(Script.java:42)`));
    }
    return records;
  }
  return [envelope(c.source, c.ns, {
    context: "default",
    ...(c.level === undefined ? {} : { level: c.level }),
    ...(c.logger === undefined ? {} : { logger: c.logger }),
    ...(c.transactionId === undefined ? {} : { mdc: { transactionId: c.transactionId } }),
    message: c.message,
    thread: c.thread,
    timestamp: isoMillis(c.ns),
    ...(c.transactionId === undefined ? {} : { transactionId: c.transactionId }),
  })];
}
