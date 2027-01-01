import { api } from "@FindPhotosOfMe/backend/convex/_generated/api";
import type { Id } from "@FindPhotosOfMe/backend/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { CONTRIBUTOR_KEY } from "@FindPhotosOfMe/backend/convex/photoKeys";

/** A gallery's uploads and their progress: all of them for its owner, or a guest's own by their contributor key. */
export default defineEventHandler(async (event): Promise<FunctionReturnType<typeof api.uploads.list>> => {
  const { collectionId, shareToken, contributorKey } = getQuery(event);
  if (typeof collectionId !== "string" || !collectionId || (shareToken !== undefined && typeof shareToken !== "string")
    || (contributorKey !== undefined && (typeof contributorKey !== "string" || !CONTRIBUTOR_KEY.test(contributorKey)))) {
    throw createError({ statusCode: 400, statusMessage: "Invalid gallery" });
  }
  setHeader(event, "cache-control", "private, no-store");
  const access = contributorKey ? { shareToken, contributorKey } : undefined;
  const convex = access ? convexClient(event) : getAuthenticatedConvex(event);
  return await convex.query(api.uploads.list, { collectionId: collectionId as Id<"collections">, access }).catch((error) => {
    if (error instanceof ConvexError) throw createError({ statusCode: 409, statusMessage: String(error.data) });
    throw error;
  });
});
