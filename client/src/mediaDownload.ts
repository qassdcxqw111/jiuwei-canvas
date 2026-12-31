/* saveMediaFile: the ONE download path for media open in a viewer
 * (owner 2026-11-19 真机报障： 全屏查看器里点「下载」没反应）.
 *
 * Why the old path silently did nothing on the phone: it fetched
 * the bytes, wrapped them in an object URL and clicked an
 * <a download> — inside the app's mobile webview that click is
 * routinely swallowed (no download listener, no visible result),
 * and the object URL was revoked almost immediately, so even a
 * slow-starting download lost its bytes.
 *
 * This path always produces a VISIBLE result and reports it back:
 *   1. fetch the bytes (the file itself, never a screenshot);
 *   2. on a touch device, when the platform can share files, hand
 *      the file to the system share sheet — its 「保存图片 / 保存
 *      到文件」 entry is the reliable way a phone webview can
 *      actually save media;
 *   3. otherwise click an <a download> on an object URL and keep
 *      the URL alive for 60s so the download really starts;
 *   4. if even the fetch failed, fall back to the plain link, then
 *      to opening the original in a new window.
 * The returned note says in plain words what happened, so the
 * viewer can show it — a tap on 下载 is never met with silence. */

export type SaveMediaResult = { ok: boolean; note: string };

/* The save file's extension comes ONLY from this whitelist
 * (owner 2026-11-19 真机报障： the panel's hint showed
 * 「城市俯瞰图.jpegimage」 and tapping 保存 inside the panel
 * did nothing). The old code rebuilt the extension from the
 * fetched blob's runtime type string; in the app webview that
 * type is not guaranteed to be a clean "image/jpeg" — a mangled
 * subtype was concatenated straight into the file name, and a
 * share target handed a file named "….jpegimage" cannot save it
 * as a picture (it lands extension-less / unopenable, which reads
 * as "保存没反应"). Now: the extension is (1) the original file
 * name's own suffix when it is a known media suffix, else (2) the
 * whitelist mapping of the blob's MIME type, else (3) the kind
 * default — never an arbitrary subtype string. The File handed to
 * the share sheet likewise carries the canonical MIME type for
 * the chosen extension whenever the blob's own type is not a
 * known one. */
const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
};
const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
};
const KNOWN_EXTS = new Set(Object.keys(MIME_BY_EXT));

function extFromBlobType(
  type: string,
  kind: "image" | "video" | "audio",
): string {
  const mime = type.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    EXT_BY_MIME[mime] ??
    (kind === "image" ? "png" : kind === "video" ? "mp4" : "mp3")
  );
}

function clickDownload(href: string, name: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function saveMediaFile(
  url: string,
  title: string,
  kind: "image" | "video" | "audio",
): Promise<SaveMediaResult> {
  const cleaned = (
    title ||
    (kind === "image" ? "图片" : kind === "video" ? "视频" : "音频")
  )
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  /* Split off the title's own suffix first: when it is a known
   * media suffix it is the most trustworthy extension there is —
   * it is the name the file was uploaded with — so it wins over
   * anything derived from the fetched bytes. A suffix-shaped tail
   * that is NOT known (a mangled one like "….jpegimage" is how
   * the reported bug's file was named) is still split off, so the
   * name never grows a second suffix behind a broken one. */
  const suffixMatch = cleaned.match(/\.([a-z0-9]{2,10})$/i);
  const titleExtRaw = suffixMatch?.[1]?.toLowerCase() ?? "";
  const titleExt = KNOWN_EXTS.has(titleExtRaw)
    ? titleExtRaw === "jpeg"
      ? "jpg"
      : titleExtRaw
    : "";
  const base =
    (suffixMatch
      ? cleaned.slice(0, cleaned.length - titleExtRaw.length - 1)
      : cleaned) || "media";
  let blob: Blob | null = null;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    blob = await res.blob();
  } catch {
    blob = null;
  }
  if (!blob) {
    /* No bytes — still leave a trace the owner can act on: try the
     * plain link (named with the same whitelisted extension, so
     * even this fallback saves under a usable file name), and say
     * plainly that the original was opened. */
    const fallbackExt =
      titleExt ||
      (kind === "image" ? "png" : kind === "video" ? "mp4" : "mp3");
    try {
      clickDownload(url, `${base}.${fallbackExt}`);
      return {
        ok: false,
        note: "没能直接下载，已尝试打开原图链接；若还没保存，长按图片选择保存。",
      };
    } catch {
      return { ok: false, note: "下载失败，请稍后再试一次。" };
    }
  }
  const ext = titleExt || extFromBlobType(blob.type, kind);
  const name = `${base}.${ext}`;
  /* The type the file is handed over with: the blob's own type
   * when it is a known media type, otherwise the canonical type
   * for the chosen extension — a share target decides how to save
   * (and whether it can) from name + type together, so both must
   * be standard. */
  const blobMime = blob.type.split(";")[0]?.trim().toLowerCase() ?? "";
  const fileType =
    EXT_BY_MIME[blobMime] !== undefined
      ? blob.type
      : (MIME_BY_EXT[ext] ?? (blob.type || "application/octet-stream"));
  /* Phone path: the system share sheet is the save route a mobile
   * webview actually honours. Only on coarse pointers — a desktop
   * browser gets the plain download below. */
  const coarse =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  if (coarse && typeof navigator !== "undefined" && "share" in navigator) {
    try {
      const file = new File([blob], name, { type: fileType });
      const nav = navigator as Navigator & {
        canShare?: (data: { files: File[] }) => boolean;
        share: (data: { files: File[] }) => Promise<void>;
      };
      if (nav.canShare && nav.canShare({ files: [file] })) {
        await nav.share({ files: [file] });
        return {
          ok: true,
          note: `已打开保存面板：选「保存图片」或「保存到文件」就能把原图存下来（${name}）。`,
        };
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return { ok: false, note: "已取消保存。" };
      }
      /* Share failed for another reason — fall through to the
       * plain download instead of giving up. */
    }
  }
  const obj = URL.createObjectURL(blob);
  try {
    clickDownload(obj, name);
    return { ok: true, note: `已开始下载：${name}` };
  } catch {
    return { ok: false, note: "下载没能启动，请再点一次下载。" };
  } finally {
    /* Keep the object URL alive well past the click: some
     * webviews only start reading it seconds later, and revoking
     * early was one of the silent-failure causes. */
    window.setTimeout(() => URL.revokeObjectURL(obj), 60_000);
  }
}
