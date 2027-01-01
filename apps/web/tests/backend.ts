import type { ServerWebSocket } from "bun";
import { readFileSync } from "node:fs";
import type { ClientMessage } from "../node_modules/convex/src/browser/sync/protocol";
import type { FunctionReturnType } from "convex/server";
import type { api } from "@FindPhotosOfMe/backend/convex/_generated/api";
import { isGalleryPhoto, originalPhotoKey } from "@FindPhotosOfMe/backend/convex/photoKeys";

type SocketData = {
  version: { querySet: number; identity: number; ts: string };
  queries: Map<number, { path: string; args: Record<string, unknown> }>;
};

export const galleryToken = "0123456789abcdef0123456789abcdef";
export const emptyGalleryToken = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const sessionCookie = "__Secure-better-auth.session_token=test-session";
export const ownerJwt = `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub: "owner", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }))}.fixture`;

// A fake R2 bucket: a public gallery of 130 photos with thumbnails and a face index, served from the landing samples,
// and a short video made from one of them, which is also its poster.
const SAMPLES = ["nx-01", "nx-02", "nx-03", "nx-04", "t01", "t02", "t03", "t04", "u03", "u04"];
const GALLERY_PHOTOS = Array.from({ length: 130 }, (_, index) => `photo-${String(index + 1).padStart(3, "0")}.jpg`);
/** What the fixture search finds. */
const FOUND = ["test-collection/photo-007.jpg", "test-collection/photo-042.jpg", "test-collection/photo-099.jpg"];
const VIDEO_KEYS = ["test-collection/toast.mp4", "test-collection/screen/toast.mp4"];
const VIDEO = readFileSync(new URL("toast.mp4", import.meta.url));
const VIDEO_POSTER = new URL("../public/landing/t01.jpg", import.meta.url);
const BUCKET_KEYS = [
  "test-collection/embeddings.json", ...VIDEO_KEYS, "test-collection/thumbs/toast.mp4",
  ...["test-collection", "preview-collection", "private-collection", "secret-collection"].flatMap((id) =>
    GALLERY_PHOTOS.flatMap((name) => [`${id}/${name}`, `${id}/thumbs/${name}`])),
].sort();

/** Answers ListObjectsV2 the way R2 does, for the keys under one prefix and after `start-after`. */
function listBucket(url: URL) {
  const prefix = url.searchParams.get("prefix") ?? "";
  const after = url.searchParams.get("start-after") ?? "";
  const max = Number(url.searchParams.get("max-keys") ?? 1000);
  const delimiter = url.searchParams.get("delimiter");
  const matching = BUCKET_KEYS.filter((key) => key.startsWith(prefix) && key > after && !(delimiter && key.slice(prefix.length).includes(delimiter)));
  const page = matching.slice(0, max);
  const contents = page.map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`).join("");
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>${prefix}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${matching.length > max}</IsTruncated>${contents}</ListBucketResult>`,
    { headers: { "content-type": "application/xml" } },
  );
}

/** Answers GetObject for the video, honouring a Range header the way R2 does. */
function readVideo(request: Request) {
  const headers = { "content-type": "video/mp4", etag: '"fixture-video"' };
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "") ?? [];
  if (from === undefined || to === undefined) return new Response(VIDEO, { headers });
  const start = from ? Number(from) : VIDEO.length - Number(to);
  const end = from && to ? Math.min(Number(to), VIDEO.length - 1) : VIDEO.length - 1;
  return new Response(VIDEO.slice(start, end + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${VIDEO.length}` } });
}

/** Public views of the fixture galleries: one browsable, one showing only previews, one whose owner is out of balance. */
function publicGallery(id: string) {
  const base = { _id: id, subdomain: "itarena", title: "IT Arena SSR fixture", description: "Photos from both days.", imagesCount: GALLERY_PHOTOS.length, videosCount: 0 };
  if (id === "test-collection") return { ...base, videosCount: 1, previewImages: [], showAllPhotos: true };
  if (id === "preview-collection") return { ...base, previewImages: ["preview-collection/photo-001.jpg", "preview-collection/photo-002.jpg"], showAllPhotos: false };
  return null;
}

export function startBackend(port = 0) {
  let title = "IT Arena SSR fixture";
  let subdomain: string | undefined = "itarena";
  let published = true;
  let description = "Owner-only description";
  let galleryId = "test-collection";
  let imagesCount = 2742;
  let showAllPhotos = true;
  let sharing = "subdomain";
  let crowdsource = false;
  let listingError = false;
  let timestamp = 0;
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const collection = () => ({
    _id: galleryId, _creationTime: 1700000000000, ...(subdomain ? { subdomain } : {}),
    title, description, imagesCount, videosCount: 1, published, showAllPhotos, sharing, crowdsource, shareToken: galleryToken,
    status: "complete", previewImages: ["test-collection/photo-001.jpg"], createdBy: "owner",
  });
  const secretGallery = (token: unknown) => token === galleryToken || token === emptyGalleryToken ? {
    _id: token === galleryToken ? "secret-collection" : "empty-collection", title: "Our weekend together", description: "A little of the weekend, from everyone’s point of view.",
    imagesCount: token === galleryToken ? GALLERY_PHOTOS.length : 0, videosCount: 0, previewImages: [], showAllPhotos: true, crowdsource: true,
  } : null;
  const publicView = (id: string, token?: unknown) => id === "secret-collection" || id === "empty-collection"
    ? secretGallery(token)?._id === id ? secretGallery(token) : null : id === galleryId
    ? published ? { ...publicGallery("test-collection"), ...collection() } : null
    : publicGallery(id);
  // Uploads the dashboard starts, the batches it registers, and the photos it puts in R2
  const uploads: Array<Record<string, unknown> & { _id: string; photos: number; sent: number; processed: number; saved: number }> = [];
  // How the next selfie searches end and how long the search service takes, for walking through every search state.
  let search: { outcome: "found" | "none" | "no_face" | "failed" | "paused"; delayMs: number } = { outcome: "found", delayMs: 0 };
  const searchRequest = () => ({
    _id: "fixture-search", collectionId: "test-collection", imagesFound: search.outcome === "found" ? FOUND : [],
    ...(search.outcome === "no_face" || search.outcome === "failed" ? { status: "error", error: search.outcome } : { status: "complete" }),
  });
  const batches: Array<{ uploadId: string; first: number; names: string[] }> = [];
  const putKeys: string[] = [];
  type Staged = Omit<FunctionReturnType<typeof api.uploads.getStagingBatch>, "batchId" | "collectionId" | "uploadId"> & {
    batchId: string; collectionId: string; uploadId: string; first: number;
  };
  const staging = new Map<string, Staged>();
  const storedSizes = new Map<string, number>();
  function canUpload(uploadId: unknown, access: unknown, request: Request) {
    const upload = uploads.find((item) => item._id === uploadId);
    if (!upload) return false;
    if (request.headers.get("authorization") === `Bearer ${ownerJwt}`) return true;
    return Boolean(access && typeof access === "object" && "contributorKey" in access
      && typeof upload.collectionId === "string" && publicView(upload.collectionId, "shareToken" in access ? access.shareToken : undefined)?.crowdsource
      && upload.contributorKey === access.contributorKey);
  }
  function mutate(path: string, args: Record<string, any>) {
    if (path === "collections:create") {
      galleryId = "private-collection";
      title = args.title;
      description = args.description;
      subdomain = undefined;
      published = false;
      sharing = "link";
      imagesCount = 0;
      return galleryId;
    }
    if (path === "collections:update") {
      title = args.title;
      description = args.description;
      subdomain = args.subdomain || undefined;
      showAllPhotos = args.showAllPhotos ?? showAllPhotos;
      sharing = args.sharing ?? sharing;
      crowdsource = args.crowdsource ?? crowdsource;
    }
    if (path === "collections:setPublished") published = args.published;
    if (path === "uploads:start") {
      // Like Convex, adding the same files again continues an interrupted upload.
      const interrupted = uploads.find((item) => item.collectionId === args.collectionId && item.contributorKey === args.access?.contributorKey
        && item.name === args.name && item.size === args.size && item.photos === args.photos && item.sent < item.photos);
      if (interrupted) return { uploadId: interrupted._id, sent: interrupted.sent };
      const upload = { _id: `upload-${uploads.length + 1}`, _creationTime: Date.now(), ...args, contributorKey: args.access?.contributorKey, sent: 0, processed: 0, saved: 0, failed: 0, progress: 0 };
      uploads.unshift(upload);
      return { uploadId: upload._id, sent: 0 };
    }
    if (path === "uploads:prepareBatch") {
      const existing = [...staging.values()].find((batch) => batch.uploadId === args.uploadId && batch.first === args.first);
      if (existing) return { batchId: existing.batchId, collectionId: existing.collectionId, expiresAt: existing.expiresAt };
      const upload = uploads.find((item) => item._id === args.uploadId)!;
      const batch = { batchId: `batch-${staging.size + 1}`, collectionId: String(upload.collectionId), uploadId: upload._id,
        first: args.first, names: args.photos.map((photo: { name: string }) => photo.name), sizes: args.photos.map((photo: { size: number }) => photo.size),
        expiresAt: Date.now() + 900000, status: "staging" as const };
      staging.set(batch.batchId, batch);
      return { batchId: batch.batchId, collectionId: batch.collectionId, expiresAt: batch.expiresAt };
    }
    if (path === "uploads:commitBatchForService") {
      const batch = staging.get(args.id)!;
      if (batch.status !== "staging") return null;
      batches.push({ uploadId: batch.uploadId, first: batch.first, names: batch.names });
      const upload = uploads.find((item) => item._id === batch.uploadId)!;
      upload.sent = batch.first + batch.names.length;
      batch.status = "pending";
    }
    return null;
  }
  const result = (path: string, args: Record<string, unknown> = {}) => path === "collections:getPublicByToken" ? secretGallery(args.shareToken)
    : path === "uploads:list" ? uploads.filter((upload) => !args.access || upload.collectionId === args.collectionId && typeof args.access === "object" && args.access !== null && "contributorKey" in args.access && upload.contributorKey === args.access.contributorKey)
    : path === "collections:getAll" ? [collection()]
    : path === "balances:mine" ? { credit: 3250, paid: false }
    : path === "searchRequests:get" ? searchRequest()
    : path === "collections:getPublicBySubdomain" ? publicView(galleryId)
    : collection();
  function transition(socket: ServerWebSocket<SocketData>, querySet = socket.data.version.querySet, identity = socket.data.version.identity) {
    const startVersion = socket.data.version;
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64LE(BigInt(++timestamp));
    const endVersion = { querySet, identity, ts: ts.toString("base64") };
    socket.send(JSON.stringify({ type: "Transition", startVersion, endVersion,
      modifications: [...socket.data.queries].map(([queryId, query]) => ({
        type: "QueryUpdated", queryId, value: result(query.path, query.args), logLines: [], journal: null,
      })),
    }));
    socket.data.version = endVersion;
  }
  return Bun.serve({
  port,
  async fetch(request, server) {
    if (request.headers.get("upgrade") === "websocket") {
      if (server.upgrade(request, { data: { version: { querySet: 0, identity: 0, ts: "AAAAAAAAAAA=" }, queries: new Map() } })) return;
    }
    if (new URL(request.url).pathname === "/__fixture/uploads") {
      // Posting adds uploads as they are, such as a day of guests' photos, for looking at the dashboard by hand.
      if (request.method === "POST") {
        uploads.push(...await request.json());
        for (const socket of sockets) transition(socket);
      }
      return Response.json({ uploads, batches, putKeys });
    }
    if (new URL(request.url).pathname === "/__fixture/title") {
      title = await request.text();
      for (const socket of sockets) transition(socket);
      return new Response("Updated");
    }
    // Exercise reactive gallery changes and recovery from storage outages in the browser.
    if (new URL(request.url).pathname === "/__fixture/gallery") {
      const changes: { imagesCount?: number; showAllPhotos?: boolean; crowdsource?: boolean; listingError?: boolean } = await request.json();
      imagesCount = changes.imagesCount ?? imagesCount;
      crowdsource = changes.crowdsource ?? crowdsource;
      showAllPhotos = changes.showAllPhotos ?? showAllPhotos;
      listingError = changes.listingError ?? listingError;
      for (const socket of sockets) transition(socket);
      return Response.json({ imagesCount, showAllPhotos, crowdsource, listingError });
    }
    if (new URL(request.url).pathname === "/__fixture/search") {
      search = { ...search, ...await request.json() };
      return Response.json(search);
    }
    // Finishes processing the oldest upload still waiting for it, leaving out `failed` of its photos.
    if (new URL(request.url).pathname === "/__fixture/process") {
      const { failed = 0 }: { failed?: number } = await request.json();
      const upload = uploads.findLast((item) => item.sent === item.photos && item.processed < item.photos);
      if (!upload) return new Response("No upload is waiting for processing", { status: 409 });
      Object.assign(upload, { processed: upload.photos, saved: upload.photos - failed, failed });
      for (const socket of sockets) transition(socket);
      return Response.json(upload);
    }
    const url = new URL(request.url);
    const path = url.pathname;
    // Like Convex, a token it can't verify fails the whole call, even for functions that never read it.
    const claims = request.headers.get("authorization")?.match(/^Bearer [^.]+\.([^.]+)\./)?.[1];
    if ((path === "/api/query" || path === "/api/mutation") && claims && JSON.parse(atob(claims)).exp * 1000 < Date.now()) {
      return Response.json({ code: "InvalidAuthHeader", message: "Could not verify token" }, { status: 401 });
    }
    if (path.replace(/\/$/, "") === "/r2/fixture-bucket" && url.searchParams.get("list-type") === "2") {
      return listingError ? new Response("Fixture storage unavailable", { status: 503 }) : listBucket(url);
    }
    // The browser puts photos straight into R2 with signed links, across origins like the real bucket.
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "PUT", "access-control-allow-headers": "content-type" };
    if (path.startsWith("/r2/fixture-bucket/") && request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (path.startsWith("/r2/fixture-bucket/") && request.method === "PUT") {
      const key = decodeURIComponent(path.slice("/r2/fixture-bucket/".length));
      storedSizes.set(key, (await request.arrayBuffer()).byteLength);
      putKeys.push(key);
      return new Response(null, { headers: cors });
    }
    if (path.startsWith("/r2/fixture-bucket/uploads/") && request.method === "HEAD") {
      const size = storedSizes.get(decodeURIComponent(path.slice("/r2/fixture-bucket/".length)));
      return size === undefined ? new Response(null, { status: 404 }) : new Response(null, { headers: { "content-length": String(size) } });
    }
    if (path.startsWith("/r2/fixture-bucket/")) {
      const key = decodeURIComponent(path.slice("/r2/fixture-bucket/".length));
      if (VIDEO_KEYS.includes(key)) return readVideo(request);
      if (key === "test-collection/thumbs/toast.mp4") return new Response(Bun.file(VIDEO_POSTER));
      const index = BUCKET_KEYS.indexOf(key);
      if (index < 0) return new Response("NoSuchKey", { status: 404 });
      return new Response(Bun.file(new URL(`../public/landing/${SAMPLES[index % SAMPLES.length]}.jpg`, import.meta.url)), { headers: { etag: `"fixture-${index}"` } });
    }
    if (path === "/api/auth/email-otp/send-verification-otp") return Response.json({ success: true });
    if (path === "/api/auth/sign-in/email-otp") {
      return Response.json({ token: "test-session" }, {
        headers: { "set-cookie": `${sessionCookie}; Path=/; HttpOnly; Secure; SameSite=Lax` },
      });
    }
    if (path === "/api/auth/sign-out") {
      return Response.json({ success: true }, { headers: {
        "set-cookie": "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
      } });
    }
    if (path === "/api/auth/sign-in/social") {
      const body = await request.json();
      return Response.json({ url: body.callbackURL });
    }
    if (path === "/api/auth/cross-domain/one-time-token/verify") {
      const body = await request.json();
      if (body.token !== "valid-once") return new Response(null, { status: 401 });
      return Response.json({ session: { token: "test-session" } }, { headers: {
        "set-cookie": `${sessionCookie}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      } });
    }
    const signedIn = request.headers.get("cookie")?.includes("test-session");
    if (path === "/api/auth/get-session") return Response.json(signedIn ? {
      session: { id: "session-1", userId: "owner", expiresAt: "2099-01-01T00:00:00Z" },
      user: { id: "owner", email: "owner@example.com", name: "Owner" },
    } : null);
    if (path === "/api/auth/convex/token") return Response.json(signedIn ? { token: ownerJwt } : {}, { status: signedIn ? 200 : 401 });
    if (path === "/api/mutation") {
      const body = await request.json();
      if (body.path === "uploads:prepareBatch" || body.path === "uploads:commitBatchForService") {
        const args = body.args[0];
        const allowed = body.path === "uploads:prepareBatch" ? canUpload(args.uploadId, args.access, request)
          : args.serviceToken === "fixture-service-token" && staging.has(args.id);
        if (!allowed) return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "Not authorized", logLines: [] });
        const value = mutate(body.path, args);
        for (const socket of sockets) transition(socket);
        return Response.json({ status: "success", value, logLines: [] });
      }
      if (body.path === "uploads:start" && body.args[0].access) {
        const args = body.args[0];
        if (!publicView(args.collectionId, args.access.shareToken)?.crowdsource) return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "Uploads are closed", logLines: [] });
        return Response.json({ status: "success", value: mutate(body.path, args), logLines: [] });
      }
      if (body.path === "searchRequests:create" && body.args[0].collectionId === "private-collection" && request.headers.get("authorization") !== `Bearer ${ownerJwt}`) {
        return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "This gallery is private", logLines: [] });
      }
      if (body.path === "searchRequests:create" && (body.args[0].collectionId === "paused-collection" || search.outcome === "paused")) {
        return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "Searching is paused for this gallery. Please ask its owner to top up.", logLines: [] });
      }
      if (body.path === "searchRequests:create" && body.args[0].collectionId === "secret-collection" && body.args[0].shareToken !== galleryToken) {
        return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "This gallery is private", logLines: [] });
      }
      if (body.path === "searchRequests:create") return Response.json({ status: "success", value: "fixture-search", logLines: [] });
      if (request.headers.get("authorization") !== `Bearer ${ownerJwt}`) return new Response(null, { status: 401 });
      return Response.json({ status: "success", value: mutate(body.path, body.args[0]), logLines: [] });
    }
    if (path === "/api/search-photos") {
      const form = await request.formData();
      if (request.headers.get("authorization") !== "Bearer fixture-service-token" || form.get("search_request_id") !== "fixture-search" || !form.get("reference_photo")) {
        return new Response("Invalid search", { status: 400 });
      }
      await Bun.sleep(search.delayMs);
      return Response.json({ success: true });
    }
    if (path === "/api/query") {
      const body = await request.json();
      if (body.path === "collections:canReadPhoto") {
        const original = originalPhotoKey(body.args[0].key) ?? "";
        const id = original.split("/")[0];
        const gallery = publicView(id, body.args[0].shareToken);
        const owner = request.headers.get("authorization") === `Bearer ${ownerJwt}`;
        const requestId = body.args[0].requestId;
        if (requestId !== undefined) {
          const allowed = requestId === "fixture-search" ? id === "test-collection" && published && FOUND.includes(original)
            : requestId === "private-search" && owner && original === "private-collection/photo-007.jpg";
          return Response.json({ status: "success", value: allowed, logLines: [] });
        }
        const allowed = isGalleryPhoto(original) && (
          Boolean(gallery && (gallery.showAllPhotos || gallery.previewImages.includes(original))) ||
          (owner && ["test-collection", "preview-collection", "private-collection"].includes(id))
        );
        return Response.json({ status: "success", value: allowed, logLines: [] });
      }
      if (body.path === "collections:getPublicBySubdomain") return Response.json({ status: "success", value: publicView(galleryId), logLines: [] });
      if (body.path === "collections:getPublicByToken") return Response.json({ status: "success", value: secretGallery(body.args[0].shareToken), logLines: [] });
      if (body.path === "collections:getPublic") return Response.json({ status: "success", value: publicView(body.args[0].id, body.args[0].shareToken), logLines: [] });
      if (body.path === "uploads:getStagingBatch") {
        const args = body.args[0];
        const batch = staging.get(args.id);
        if (!batch || !canUpload(batch.uploadId, args.access, request)) return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "Not authorized", logLines: [] });
        return Response.json({ status: "success", value: batch, logLines: [] });
      }
      if (body.path === "uploads:list" && body.args[0].access) {
        const { collectionId, access } = body.args[0];
        if (!publicView(collectionId, access.shareToken)?.crowdsource) return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: "This gallery is private or offline.", logLines: [] });
        return Response.json({ status: "success", value: result(body.path, body.args[0]), logLines: [] });
      }
      if (body.path === "searchRequests:get") {
        // Like Convex: guest searches while their gallery is online, owner searches only for the owner.
        const owner = request.headers.get("authorization") === `Bearer ${ownerJwt}`;
        const value = body.args[0].id === "fixture-search" && published ? searchRequest()
          : body.args[0].id === "private-search" && owner ? { ...searchRequest(), _id: "private-search", collectionId: "private-collection" } : null;
        return Response.json({ status: "success", value, logLines: [] });
      }
      if (body.path === "searchRequests:authorizeImages") {
        const allowed = body.args[0].id === "fixture-search" ? published && body.args[0].keys.every((key: string) => FOUND.includes(key))
          : body.args[0].id === "private-search" && request.headers.get("authorization") === `Bearer ${ownerJwt}` && body.args[0].keys.every((key: string) => key === "private-collection/photo-007.jpg");
        return Response.json({ status: "success", value: allowed, logLines: [] });
      }
      if (request.headers.get("authorization") !== `Bearer ${ownerJwt}`) return new Response(null, { status: 401 });
      return Response.json({ status: "success", value: result(body.path), logLines: [] });
    }
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    open(socket: ServerWebSocket<SocketData>) { sockets.add(socket); },
    close(socket: ServerWebSocket<SocketData>) { sockets.delete(socket); },
    message(socket: ServerWebSocket<SocketData>, raw: string | Buffer) {
      const message: ClientMessage = JSON.parse(raw.toString());
      if (message.type === "Authenticate") transition(socket, undefined, message.baseVersion + 1);
      if (message.type === "Mutation") {
        // The client resolves a mutation once it sees a transition at the mutation's timestamp, so one follows.
        const ts = Buffer.alloc(8);
        ts.writeBigUInt64LE(BigInt(timestamp + 1));
        const value = mutate(message.udfPath, message.args[0] as Record<string, any>);
        socket.send(JSON.stringify({ type: "MutationResponse", requestId: message.requestId, success: true, result: value, ts: ts.toString("base64"), logLines: [] }));
        for (const each of sockets) transition(each);
      }
      if (message.type === "ModifyQuerySet") {
        for (const modification of message.modifications) {
          if (modification.type === "Add") socket.data.queries.set(modification.queryId, { path: modification.udfPath, args: modification.args[0] as Record<string, unknown> });
          else socket.data.queries.delete(modification.queryId);
        }
        transition(socket, message.newVersion);
      }
    },
  },
});
}

if (import.meta.main) startBackend(3211);
