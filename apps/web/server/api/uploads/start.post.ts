import { api } from "@FindPhotosOfMe/backend/convex/_generated/api";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { CONTRIBUTOR_KEY } from "@FindPhotosOfMe/backend/convex/photoKeys";

type Body = Partial<FunctionArgs<typeof api.uploads.start>>;

/** Starts an upload, or continues one with the same name and size, for a signed-in owner or a guest with access. */
export default defineEventHandler(async (event): Promise<FunctionReturnType<typeof api.uploads.start>> => {
  const { collectionId, name, size, photos, access } = (await readBody<Body>(event)) ?? {};
  if (typeof collectionId !== "string" || !collectionId || typeof name !== "string" || !name
    || typeof size !== "number" || typeof photos !== "number"
    || (access !== undefined && (typeof access?.contributorKey !== "string" || !CONTRIBUTOR_KEY.test(access.contributorKey)
      || (access.shareToken !== undefined && typeof access.shareToken !== "string")))) {
    throw createError({ statusCode: 400, statusMessage: "Invalid upload" });
  }
  setHeader(event, "cache-control", "private, no-store");
  const convex = access ? convexClient(event) : getAuthenticatedConvex(event);
  // A refused upload (offline gallery, guest uploads off, or an empty balance) comes back as a ConvexError meant for people.
  return await convex.mutation(api.uploads.start, { collectionId, name, size, photos, access }).catch((error) => {
    if (error instanceof ConvexError) throw createError({ statusCode: 409, statusMessage: String(error.data) });
    throw error;
  });
});
