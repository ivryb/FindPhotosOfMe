import { afterAll, beforeAll, expect, test } from "bun:test";

import type { GalleryPhotos } from "#shared/types/gallery";
import { mediaLinks } from "../shared/utils/media";
import { startApp } from "./app";
import { ownerJwt, sessionCookie } from "./backend";

let app: Awaited<ReturnType<typeof startApp>>;

beforeAll(async () => {
  app = await startApp(3213);
}, 90000);

afterAll(() => app?.stop());

const list = async (gallery: string) => {
  const response = await fetch(`${app.origin}/api/galleries/${gallery}/photos`);
  return { status: response.status, body: response.ok ? (await response.json() as GalleryPhotos) : undefined };
};
const status = async (link: string) => (await fetch(app.origin + link)).status;

test("public photos and thumbnails load from stable URLs without signatures", async () => {
  for (const link of ["/media/test-collection/photo-001.jpg", "/media/test-collection/thumbs/photo-001.jpg", "/media/test-collection/photo-001.jpg?d=1&s=expired&g=1"]) {
    const response = await fetch(app.origin + link);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/jpeg");
  }
});

test("gallery listings return photo keys without expiring access tokens", async () => {
  const { body } = await list("test-collection");
  expect(body && Object.keys(body)).toEqual(["keys"]);
});

test("private photos load with the owner's session and reject anonymous or forged access", async () => {
  const url = `${app.origin}/media/private-collection/photo-001.jpg`;
  expect((await fetch(url)).status).toBe(403);
  expect((await fetch(`${url}?s=forged&g=1`)).status).toBe(403);
  expect((await fetch(url, { headers: { cookie: sessionCookie } })).status).toBe(200);
  expect((await fetch(url, { headers: { authorization: `Bearer ${ownerJwt}` } })).status).toBe(200);
});

test("browsers keep a photo for ten minutes, then ask the Worker again so changed access still applies", async () => {
  const response = await fetch(`${app.origin}/media/test-collection/photo-001.jpg`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, max-age=600");
  const etag = response.headers.get("etag");
  expect(etag).not.toBeNull();
  const revalidated = await fetch(`${app.origin}/media/test-collection/photo-001.jpg`, { headers: { "if-none-match": etag! } });
  expect(revalidated.status).toBe(304);
  expect(await revalidated.text()).toBe("");
});

async function browsable() {
  const { body } = await list("test-collection");
  if (!body) throw new Error("Expected a browsable gallery");
  return body;
}

test("a browsable gallery returns every photo and video at once, without their copies or the face index", async () => {
  const { keys } = await browsable();
  expect(keys).toHaveLength(131);
  expect(new Set(keys).size).toBe(131);
  expect(keys[0]).toBe("test-collection/photo-001.jpg");
  expect(keys).toContain("test-collection/toast.mp4");
  expect(keys.some((key) => key.includes("thumbs/") || key.includes("screen/") || key.endsWith("embeddings.json"))).toBe(false);
});

test("videos stream in parts, so browsers start playing and seek without loading the whole file", async () => {
  const file = new Uint8Array(await Bun.file(new URL("toast.mp4", import.meta.url)).arrayBuffer());
  const last = file.length - 1;
  const video = mediaLinks("test-collection/toast.mp4");
  const part = async (range: string) => {
    const response = await fetch(app.origin + video.screen, { headers: { range } });
    return { status: response.status, range: response.headers.get("content-range"), type: response.headers.get("content-type"), bytes: new Uint8Array(await response.arrayBuffer()) };
  };
  expect(await part("bytes=100-199")).toEqual({ status: 206, range: `bytes 100-199/${file.length}`, type: "video/mp4", bytes: file.slice(100, 200) });
  expect(await part("bytes=0-1")).toMatchObject({ range: `bytes 0-1/${file.length}`, bytes: file.slice(0, 2) });
  expect(await part("bytes=1000-")).toMatchObject({ status: 206, range: `bytes 1000-${last}/${file.length}`, bytes: file.slice(1000) });
  expect(await part("bytes=-10")).toMatchObject({ status: 206, range: `bytes ${last - 9}-${last}/${file.length}`, bytes: file.slice(-10) });
  expect((await part(`bytes=${last - 9}-${last + 1000}`)).range).toBe(`bytes ${last - 9}-${last}/${file.length}`);

  const whole = await fetch(app.origin + video.full);
  expect(whole.status).toBe(200);
  expect(whole.headers.get("accept-ranges")).toBe("bytes");
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(file);
  expect((await fetch(app.origin + video.thumb)).headers.get("content-type")).toContain("image/");
  expect((await fetch(`${app.origin}/media/other-collection/screen/toast.mp4`, { headers: { range: "bytes=0-1" } })).status).toBe(403);
});

test("each photo's links load its thumbnail and full photo through this site", async () => {
  const { keys } = await browsable();
  const first = mediaLinks(keys[0]!);
  expect(first.thumb).toBe("/media/test-collection/thumbs/photo-001.jpg");
  const [thumb, full] = await Promise.all([fetch(app.origin + first.thumb), fetch(app.origin + first.full)]);
  expect(thumb.status).toBe(200);
  expect(full.status).toBe(200);
  expect(full.headers.get("content-type")).toContain("image/jpeg");
  expect(full.headers.get("cache-control")).toBe("private, max-age=600");
  expect(full.headers.get("content-disposition")).toBeNull();
});

test("media routes expose only photos of accessible galleries", async () => {
  expect(await status("/media/test-collection/thumbs/photo-042.jpg")).toBe(200);
  for (const link of ["/media/test-collection/embeddings.json", "/media/test-collection/faces/index.npz", "/media/other-collection/photo-001.jpg"]) {
    expect(await status(link)).toBe(403);
  }
});

test("a gallery that shows only previews returns and serves just those photos", async () => {
  const { body } = await list("preview-collection");
  expect(body?.keys).toEqual(["preview-collection/photo-001.jpg", "preview-collection/photo-002.jpg"]);
  expect(await status("/media/preview-collection/thumbs/photo-001.jpg")).toBe(200);
  for (const link of ["/media/preview-collection/photo-003.jpg", "/media/preview-collection/photo-003.jpg?g=1&s=forged"]) {
    expect(await status(link)).toBe(403);
  }
});

test("a gallery that isn't online has no photos to list", async () => {
  expect((await list("offline-collection")).status).toBe(404);
});

test("owners can list photos of a private gallery while anonymous visitors cannot", async () => {
  expect((await list("private-collection")).status).toBe(404);
  const response = await fetch(`${app.origin}/api/galleries/private-collection/photos`, {
    headers: { authorization: `Bearer ${ownerJwt}` },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

test("unpublishing closes previously issued public photo URLs while owners retain access", async () => {
  const url = `${app.origin}/media/test-collection/photo-001.jpg`;
  expect((await fetch(url)).status).toBe(200);
  const publish = (published: boolean) => fetch(`${app.backendOrigin}/api/mutation`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ownerJwt}` },
    body: JSON.stringify({ path: "collections:setPublished", args: [{ id: "test-collection", published }], format: "json" }),
  });
  try {
    expect((await publish(false)).status).toBe(200);
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(`${url}?d=1&s=old&g=1`)).status).toBe(403);
    expect((await fetch(url, { headers: { cookie: sessionCookie } })).status).toBe(200);
  } finally {
    await publish(true);
  }
});

test("secret galleries render anonymously with crawler and referrer protection, including when empty", async () => {
  const { galleryToken, emptyGalleryToken } = await import("./backend");
  for (const token of [galleryToken, emptyGalleryToken]) {
    const response = await fetch(`${app.origin}/gallery/${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const html = await response.text();
    expect(html).toContain("Add photos");
    expect(html).toContain('name="robots" content="noindex, nofollow, noarchive"');
  }
  expect((await fetch(`${app.origin}/gallery/invalid-token`)).status).toBe(404);
  expect(await (await fetch(`${app.origin}/robots.txt`)).text()).toContain("Disallow: /gallery/");
});

test("gallery listing and every media URL forward the secret credential", async () => {
  const { galleryToken } = await import("./backend");
  const endpoint = `${app.origin}/api/galleries/secret-collection/photos`;
  expect((await fetch(endpoint)).status).toBe(404);
  expect((await fetch(`${endpoint}?shareToken=wrong`)).status).toBe(404);
  const response = await fetch(`${endpoint}?shareToken=${galleryToken}`);
  expect(response.status).toBe(200);
  const { keys } = await response.json() as GalleryPhotos;
  expect(keys.length).toBe(130);
  const photo = mediaLinks(keys[0]!, { shareToken: galleryToken });
  for (const link of [photo.full, photo.thumb, photo.download]) {
    expect(await status(link)).toBe(200);
    expect(await status(link.replace(galleryToken, "wrong"))).toBe(403);
  }
});


test("selfie searches forward the gallery link credential", async () => {
  const { galleryToken } = await import("./backend");
  const search = (token?: string) => {
    const body = new FormData();
    body.append("collection_id", "secret-collection");
    body.append("reference_photo", new Blob(["fixture-image"], { type: "image/jpeg" }), "selfie.jpg");
    if (token) body.append("share_token", token);
    return fetch(`${app.origin}/api/search`, { method: "POST", body });
  };
  expect((await search()).status).toBe(409);
  expect((await search("wrong")).status).toBe(409);
  expect((await search(galleryToken)).status).toBe(200);
});

test("the app's JSON API opens gallery links, starts and lists uploads, and reads searches with the web's access checks", async () => {
  const { galleryToken } = await import("./backend");
  const owner = { authorization: `Bearer ${ownerJwt}` };
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${app.origin}/api/${path}`, { headers });

  const gallery = await get(`galleries/public?shareToken=${galleryToken}`);
  expect(gallery.status).toBe(200);
  expect(gallery.headers.get("cache-control")).toContain("no-store");
  expect(await gallery.json()).toMatchObject({ _id: "secret-collection", crowdsource: true });
  expect((await get("galleries/public?shareToken=wrong")).status).toBe(404);
  expect(await (await get("galleries/public?subdomain=itarena")).json()).toMatchObject({ _id: "test-collection" });
  expect((await get("galleries/public")).status).toBe(400);
  const expired = { authorization: `Bearer ${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub: "owner", exp: 1 }))}.fixture` };
  expect((await get(`galleries/public?shareToken=${galleryToken}`, expired)).status).toBe(200);

  const access = { shareToken: galleryToken, contributorKey: "d".repeat(32) };
  const upload = { collectionId: "secret-collection", name: "IMG_0001.heic", size: 5, photos: 1 };
  const start = (body: object, headers: Record<string, string> = {}) => fetch(`${app.origin}/api/uploads/start`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  expect((await start(upload)).status).toBe(401);
  expect((await start({ ...upload, access: { ...access, shareToken: "wrong" } })).status).toBe(409);
  expect((await start({ ...upload, size: "5", access })).status).toBe(400);
  // What Swift's UUID().uuidString gives, rather than the 32 lowercase hex characters keys are
  expect((await start({ ...upload, access: { ...access, contributorKey: "E621E1F8-C36C-495A-93FC-0C247A3E6E5F" } })).status).toBe(400);
  expect((await start({ ...upload, collectionId: "test-collection" }, expired)).status).toBe(401);
  const started = await start({ ...upload, access });
  expect(started.status).toBe(200);
  expect(started.headers.get("cache-control")).toContain("no-store");
  const { uploadId, sent } = await started.json() as { uploadId: string; sent: number };
  expect(sent).toBe(0);
  expect((await start({ ...upload, collectionId: "test-collection" }, owner)).status).toBe(200);

  const uploads = async (query: string, headers: Record<string, string> = {}) => {
    const response = await get(`uploads?collectionId=secret-collection&${query}`, headers);
    return { status: response.status, ids: response.ok ? (await response.json() as { _id: string }[]).map((item) => item._id) : [] };
  };
  expect(await uploads(`shareToken=${galleryToken}&contributorKey=${access.contributorKey}`)).toEqual({ status: 200, ids: [uploadId] });
  expect((await uploads(`shareToken=${galleryToken}&contributorKey=${"e".repeat(32)}`)).ids).toEqual([]);
  expect((await uploads(`shareToken=wrong&contributorKey=${access.contributorKey}`)).status).toBe(409);
  expect((await uploads("contributorKey=E621E1F8")).status).toBe(400);
  expect((await uploads("")).status).toBe(401);
  expect((await uploads("", owner)).ids).toContain(uploadId);

  const search = await get("search/fixture-search");
  expect(search.status).toBe(200);
  expect(search.headers.get("cache-control")).toContain("no-store");
  expect(await search.json()).toMatchObject({ status: "complete", imagesFound: expect.arrayContaining(["test-collection/photo-007.jpg"]) });
  expect((await get("search/private-search")).status).toBe(404);
  expect((await get("search/private-search", { authorization: "Bearer null" })).status).toBe(404);
  expect((await get("search/private-search", owner)).status).toBe(200);
  expect((await get("search/fixture-search", expired)).status).toBe(401);
  // Older routes the app also calls answer an expired sign-in the same way.
  expect((await get("galleries/test-collection/photos", expired)).status).toBe(401);
  const selfie = new FormData();
  selfie.append("collection_id", "test-collection");
  selfie.append("reference_photo", new Blob(["fixture-image"], { type: "image/heic" }), "selfie.heic");
  expect((await fetch(`${app.origin}/api/search`, { method: "POST", body: selfie, headers: expired })).status).toBe(401);
  expect((await fetch(`${app.origin}/api/r2/authorize`, {
    method: "POST", headers: { "content-type": "application/json", ...expired }, body: JSON.stringify({ requestId: "fixture-search", keys: [] }),
  })).status).toBe(401);
});

test("HEIC photos fall back to their screen copy, never the original browsers can't show, and download as they are", () => {
  const photo = mediaLinks("test-collection/tag-IMG_0001.heic");
  expect(photo.full).toBe("/media/test-collection/screen/tag-IMG_0001.heic");
  expect(photo.download).toBe("/media/test-collection/tag-IMG_0001.heic?download=1");
  expect(mediaLinks("test-collection/photo-001.jpg").full).toBe("/media/test-collection/photo-001.jpg");
});

test("anonymous upload completion checks the contributor and exact stored sizes before charging", async () => {
  const { galleryToken } = await import("./backend");
  const access = { shareToken: galleryToken, contributorKey: "a".repeat(32) };
  const started = await fetch(`${app.backendOrigin}/api/mutation`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "uploads:start", args: [{ collectionId: "secret-collection", name: "guest.jpg", size: 5, photos: 1, access }], format: "json" }),
  });
  const { value: { uploadId } } = await started.json();
  const post = (path: string, body: object) => fetch(`${app.origin}/api/uploads/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const signed = await post("presign", { uploadId, first: 0, photos: [{ name: "guest.jpg", size: 5 }], access });
  expect(signed.status).toBe(200);
  const { batchId, urls } = await signed.json() as { batchId: string; urls: string[] };
  const finish = (contributor = access) => post("complete", { batchId, access: contributor });
  expect((await finish({ ...access, contributorKey: "b".repeat(32) })).status).toBe(409);
  // The fake bucket permits an incorrectly sized PUT so the real completion route must catch it.
  await fetch(urls[0]!, { method: "PUT", body: "bad", headers: { "content-type": "image/jpeg" } });
  expect((await finish()).status).toBe(409);
  let uploaded = await (await fetch(`${app.backendOrigin}/__fixture/uploads`)).json();
  expect(uploaded.batches.filter((item: { uploadId: string }) => item.uploadId === uploadId)).toHaveLength(0);
  await fetch(urls[0]!, { method: "PUT", body: "photo", headers: { "content-type": "image/jpeg" } });
  expect((await finish()).status).toBe(200);
  uploaded = await (await fetch(`${app.backendOrigin}/__fixture/uploads`)).json();
  expect(uploaded.batches.filter((item: { uploadId: string }) => item.uploadId === uploadId)).toHaveLength(1);
});

test("guests get upload links for videos larger than a photo may be, signed for their type", async () => {
  const { galleryToken } = await import("./backend");
  const access = { shareToken: galleryToken, contributorKey: "c".repeat(32) };
  const started = await fetch(`${app.backendOrigin}/api/mutation`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "uploads:start", args: [{ collectionId: "secret-collection", name: "toast.mov", size: 400 * 1024 ** 2, photos: 1, access }], format: "json" }),
  });
  const { value: { uploadId } } = await started.json();
  const presign = (photos: { name: string; size: number }[]) => fetch(`${app.origin}/api/uploads/presign`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uploadId, first: 0, photos, access }),
  });
  expect((await presign([{ name: "stage.jpg", size: 60 * 1024 ** 2 }])).status).toBe(400);
  expect((await presign([{ name: "toast.mov", size: 600 * 1024 ** 2 }])).status).toBe(400);
  const signed = await presign([{ name: "toast.mov", size: 400 * 1024 ** 2 }]);
  expect(signed.status).toBe(200);
  const { urls } = await signed.json() as { urls: string[] };
  const stored = await fetch(urls[0]!, { method: "PUT", body: "v", headers: { "content-type": "video/quicktime" } });
  expect(stored.status).toBe(200);
});
