import { api } from "@FindPhotosOfMe/backend/convex/_generated/api";
import type { Id } from "@FindPhotosOfMe/backend/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";

type SearchRequest = NonNullable<FunctionReturnType<typeof api.searchRequests.get>>;

/**
 * A selfie search's status and the photos it found. Convex decides who may read it, as it does for the web page:
 * guest searches while their gallery is online, and owner searches only for the owner who signed in.
 */
export default defineEventHandler(async (event): Promise<SearchRequest> => {
  setHeader(event, "cache-control", "private, no-store");
  const id = getRouterParam(event, "id") as Id<"searchRequests">;
  const request = await getCallerConvex(event).query(api.searchRequests.get, { id });
  if (!request) throw createError({ statusCode: 404, statusMessage: "Search not found" });
  return request;
});
