import { isVideo, resizedKey } from "@FindPhotosOfMe/backend/convex/photoKeys";
import type { GalleryPhoto } from "#shared/types/gallery";

/** A photo's stable links through /media. Search results carry their request so its access can be checked. */
export function mediaLinks(key: string, { requestId, shareToken }: { requestId?: string; shareToken?: string } = {}): GalleryPhoto {
  const query = new URLSearchParams(requestId ? { requestId } : {});
  if (shareToken) query.set("shareToken", shareToken);
  const view = query.toString();
  query.set("download", "1");
  return {
    key,
    video: isVideo(key),
    thumb: mediaUrl(resizedKey(key, "thumbs"), view),
    screen: mediaUrl(resizedKey(key, "screen"), view),
    full: mediaUrl(showable(key), view),
    download: mediaUrl(key, query.toString()),
  };
}

// Pages fall back to `full` when a copy fails to load, but only Safari shows HEIC. HEIC uploads came after screen
// versions, so every one has its own, and downloads still get the original.
const showable = (key: string) => (/\.(heic|heif)$/i.test(key) ? resizedKey(key, "screen") : key);

const mediaUrl = (key: string, query: string) => `/media/${key.split("/").map(encodeURIComponent).join("/")}${query ? `?${query}` : ""}`;
