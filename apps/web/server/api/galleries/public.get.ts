import { api } from "@FindPhotosOfMe/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

type PublicGallery = NonNullable<FunctionReturnType<typeof api.collections.getPublicByToken>>;

/** A gallery's public details from its private link's token or its subdomain, for apps that open gallery links. */
export default defineEventHandler(async (event): Promise<PublicGallery> => {
  setHeader(event, "cache-control", "private, no-store");
  const { shareToken, subdomain } = getQuery(event);
  // No sign-in is passed on: these never read it, and an expired one would fail the request.
  const convex = convexClient(event);
  const gallery = typeof shareToken === "string" && shareToken ? await convex.query(api.collections.getPublicByToken, { shareToken })
    : typeof subdomain === "string" && subdomain ? await convex.query(api.collections.getPublicBySubdomain, { subdomain })
    : undefined;
  if (gallery === undefined) throw createError({ statusCode: 400, statusMessage: "A gallery link is required" });
  // Private, unpublished and offline galleries look the same as missing ones.
  if (!gallery) throw createError({ statusCode: 404, statusMessage: "Gallery not found" });
  return gallery;
});
