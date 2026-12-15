import { mountThumbnails } from "./preview";

/** Boots the output thumbnails of every battle card on the page. */
export function initGallery(root: ParentNode = document) {
  mountThumbnails(root, async (thumb, signal) => {
    const url = thumb.dataset.output;
    if (!url) return null;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error("Preview unavailable");
    return response.text();
  });
}
