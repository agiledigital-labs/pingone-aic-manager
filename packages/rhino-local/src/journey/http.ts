/** HTTP-shaped adapter for aic/run.ts invokeJourney/driveJourney. No server or test framework. */
import type { HttpRequest, HttpResponse } from "../aic/http.ts";
import type { JourneyEmulator } from "./engine.ts";
import { OAUTH_PATH } from "./oauth.ts";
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
    const query = Object.fromEntries(
      [...new Set(url.searchParams.keys())].map((key) => {
        const values = url.searchParams.getAll(key);
        return [key, values.length === 1 ? (values[0] ?? "") : values];
      }),
    );
    const sent = {
      path: url.pathname,
      // The host the caller reached, which the persistent cookie's Domain and a token's `iss` name;
      // without a query, because a log record carries the query parameters separately.
      url: `${url.origin}${url.pathname}`,
      ...(request.body ? { rawBody: request.body } : {}),
      headers,
      cookies,
    };
    const result = OAUTH_PATH.test(url.pathname)
      ? await engine.requestOAuth({ ...sent, method: request.method as "GET" | "POST", query })
      : await engine.request({
          ...sent,
          method: request.method as "POST",
          query: {
            ...query,
            authIndexType: url.searchParams.get("authIndexType") ?? "",
            authIndexValue: url.searchParams.get("authIndexValue") ?? "",
          },
        });
    return {
      status: result.status,
      headers: [
        ...(result.headers ? Object.entries(result.headers) : [["content-type", "application/json"] as [string, string]]),
        ...(result.cookies ?? []).map((cookie): [string, string] => [
          "set-cookie",
          [
            `${cookie.name}=${cookie.value}`,
            ...(cookie.expires === undefined ? [] : [`Expires=${cookie.expires}`]),
            ...(cookie.maxAge === undefined ? [] : [`Max-Age=${cookie.maxAge}`]),
            ...(cookie.path === undefined ? [] : [`Path=${cookie.path}`]),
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
