const IMAGE_HOSTS = new Set(["private-user-images.githubusercontent.com", "user-images.githubusercontent.com"]);
const UPLOAD_HINTS = ["github.com/user-attachments/assets/", "user-images.githubusercontent.com/"];

export interface ImageRef {
  url: string;
  name: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  if (!m) return undefined;
  return decodeEntities(m[2] ?? m[3] ?? "");
}

function fileName(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function isUploadedImage(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  return IMAGE_HOSTS.has(u.hostname) || (u.hostname === "github.com" && u.pathname.startsWith("/user-attachments/assets/"));
}

export function mayHaveUploads(markdown: string | null | undefined): boolean {
  return !!markdown && UPLOAD_HINTS.some((h) => markdown.includes(h));
}

export function imagesInHtml(html: string, accept: (url: string) => boolean = isUploadedImage): ImageRef[] {
  const out: ImageRef[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const src = attr(m[0], "src");
    if (!src || !accept(src) || seen.has(src)) continue;
    seen.add(src);
    const path = new URL(src).pathname;
    out.push({ url: src, name: fileName(path.slice(path.lastIndexOf("/") + 1)) });
  }
  return out;
}
