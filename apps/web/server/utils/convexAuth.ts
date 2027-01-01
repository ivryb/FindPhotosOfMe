import type { H3Event } from "h3";
import { ConvexHttpClient } from "convex/browser";

function bearerToken(event: H3Event) {
  // Anything not shaped like a JWT is ignored. Older tabs sent "Bearer null" when their token request failed,
  // which Convex rejected and these routes answered with a bare 500.
  const token = getHeader(event, "authorization")?.match(/^Bearer ([^.\s]+\.([^.\s]+)\.[^.\s]+)$/);
  if (!token) return undefined;
  // Convex refuses the whole request over an expired token, even for functions anyone may call, which also came
  // back as a bare 500. Apps resumed from the background send one often; a 401 tells them to get a new one.
  if (expiry(token[2]!) <= Date.now()) throw createError({ statusCode: 401, statusMessage: "Sign-in expired" });
  return token[1]!;
}

function expiry(payload: string) {
  try {
    const claims: unknown = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
    const exp = claims && typeof claims === "object" && "exp" in claims ? claims.exp : undefined;
    return typeof exp === "number" ? exp * 1000 : Infinity;
  } catch {
    // Convex judges tokens it can't read here.
    return Infinity;
  }
}

/** A Convex client, signed in only when given a token. */
export function convexClient(event: H3Event, token?: string) {
  const url = useRuntimeConfig(event).public.convexUrl;
  if (!url) throw createError({ statusCode: 500, statusMessage: "Convex is not configured" });
  const client = new ConvexHttpClient(url);
  if (token) client.setAuth(token);
  return client;
}

export function getAuthenticatedConvex(event: H3Event) {
  const token = bearerToken(event);
  if (!token) throw createError({ statusCode: 401, statusMessage: "Sign in required" });
  return convexClient(event, token);
}

/** Convex as whoever calls, signed in or not, for functions that decide access themselves. */
export const getCallerConvex = (event: H3Event) => convexClient(event, bearerToken(event));

export async function getCookieAuthenticatedConvex(event: H3Event) {
  setResponseHeader(event, "cache-control", "private, no-store");
  const config = useRuntimeConfig(event);
  const response = await fetch(`${config.public.convexSiteUrl}/api/auth/convex/token`, {
    headers: { cookie: getHeader(event, "cookie") ?? "" },
  });
  for (const cookie of response.headers.getSetCookie()) appendResponseHeader(event, "set-cookie", cookie);
  if (response.status === 401) throw createError({ statusCode: 401, statusMessage: "Sign in required" });
  if (!response.ok) throw createError({ statusCode: 502, statusMessage: "Could not verify session" });
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" || !("token" in data) || typeof data.token !== "string") {
    throw createError({ statusCode: 401, statusMessage: "Sign in required" });
  }
  const client = new ConvexHttpClient(config.public.convexUrl);
  client.setAuth(data.token);
  return client;
}
