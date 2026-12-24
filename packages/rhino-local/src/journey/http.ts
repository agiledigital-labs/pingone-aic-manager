/** HTTP-shaped adapter for aic/run.ts invokeJourney/driveJourney. No server or test framework. */
import type { HttpRequest, HttpResponse } from "../aic/http.ts";
import type { JourneyEmulator } from "./engine.ts";
export function journeyHttp(
  engine: JourneyEmulator,
): (request: HttpRequest) => Promise<HttpResponse> {
  return async (request) => {
    const url = new URL(request.url);
    const headers: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    for (const [key, value] of request.headerLines) (headers[key] ??= []).push(value);
    const cookie = request.headerLines
      .filter(([name]) => name.toLowerCase() === "cookie")
      .map(([, value]) => value)
      .join("; ");
    const cookies = Object.fromEntries(
      cookie
        .split(";")
        .filter(Boolean)
        .map((item) => {
          const at = item.indexOf("=");
          return [item.slice(0, at).trim(), item.slice(at + 1).trim()];
        }),
    );
    const result = await engine.request({
      method: request.method as "POST",
      path: url.pathname,
      // The host the caller reached, which the persistent cookie's Domain names; without a query,
      // because a log record carries the query parameters separately.
      url: `${url.origin}${url.pathname}`,
      query: {
        ...Object.fromEntries(
          [...new Set(url.searchParams.keys())].map((key) => {
            const values = url.searchParams.getAll(key);
            return [key, values.length === 1 ? (values[0] ?? "") : values];
          }),
        ),
        authIndexType: url.searchParams.get("authIndexType") ?? "",
        authIndexValue: url.searchParams.get("authIndexValue") ?? "",
      },
      ...(request.body ? { rawBody: request.body } : {}),
      headers,
      cookies,
    });
    return {
      status: result.status,
      headers: [
        ["content-type", "application/json"],
        ...(result.cookies ?? []).map((cookie): [string, string] => [
          "set-cookie",
          [
            `${cookie.name}=${cookie.value}`,
            `Expires=${cookie.expires}`,
            `Path=${cookie.path}`,
            ...(cookie.domain === undefined ? [] : [`Domain=${cookie.domain}`]),
            ...(cookie.secure ? ["Secure"] : []),
            ...(cookie.httpOnly ? ["HttpOnly"] : []),
            `SameSite=${cookie.sameSite}`,
          ].join("; "),
        ]),
      ],
      body: result.rawBody ?? JSON.stringify(result.body),
    };
  };
}
