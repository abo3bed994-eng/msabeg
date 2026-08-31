import * as FileSystem from "expo-file-system/legacy";
import { Platform, Alert } from "react-native";

function getExtension(uri: string): string {
  const match = uri.match(/\.([a-zA-Z0-9]+)(\?|#|$)/);
  if (match) return match[1].toLowerCase();
  if (uri.includes("video") || uri.includes("mov") || uri.includes("mp4")) return "mp4";
  return "jpg";
}

function getMimeType(ext: string): string {
  const videoExts = ["mp4", "mov", "avi", "mkv", "webm", "m4v"];
  return videoExts.includes(ext) ? "video/mp4" : "image/jpeg";
}

function isVideoUri(uri: string): boolean {
  const ext = getExtension(uri);
  return ["mp4", "mov", "avi", "mkv", "webm", "m4v"].includes(ext);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Android image pickers can return content:// URIs. Some native Firebase
// Storage versions cannot stream those providers directly, so copy the asset
// to our cache directory first and upload the local file instead.
async function toNativeUploadUri(uri: string, ext: string): Promise<{ uri: string; cleanup?: () => Promise<void> }> {
  if (Platform.OS === "web" || (!uri.startsWith("content://") && !uri.startsWith("file://"))) {
    return { uri };
  }
  const target = `${FileSystem.cacheDirectory || FileSystem.documentDirectory || ""}shamstex-upload-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
  try {
    await FileSystem.copyAsync({ from: uri, to: target });
    return {
      uri: target,
      cleanup: async () => {
        try { await FileSystem.deleteAsync(target, { idempotent: true }); } catch {}
      },
    };
  } catch (error) {
    console.warn("[upload] could not normalize native URI:", String((error as any)?.message || error));
    return { uri };
  }
}

// "media" → public product/banner media (images/, videos/).
// "private" → sensitive order images (transfer proofs, return invoices) under proofs/.
export type UploadFolder = "media" | "private";

async function uploadOnce(uri: string, dest: UploadFolder, scopeId?: string): Promise<string> {
  // Platform-resolved upload: web streams a Blob via resumable upload, native
  // streams the local file directly with putFile (see lib/fb / lib/fb.native).
  const { uploadToStorage } = await import("@/lib/fb");

  const ext = getExtension(uri);
  const isVideo = isVideoUri(uri);
  // Private uploads are bound to their order id: proofs/<orderId>/<file> so the
  // storage rules can verify order ownership. Public media: images/ or videos/.
  const prefix = dest === "private"
    ? `proofs/${scopeId && scopeId.length > 0 ? scopeId : "misc"}`
    : isVideo ? "videos" : "images";
  const filename = `${prefix}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
  const mimeType = getMimeType(ext);
  const normalized = await toNativeUploadUri(uri, ext);
  try {
    return await uploadToStorage(filename, normalized.uri, mimeType);
  } finally {
    await normalized.cleanup?.();
  }
}

let lastUploadError: string = "";
export function getLastUploadError(): string {
  return lastUploadError;
}

function getUploadErrorMessage(): string {
  const raw = lastUploadError || "unknown";
  const normalized = raw.toLowerCase();
  if (normalized.includes("storage/unknown") || normalized.includes("storage service") || normalized.includes("billing") || normalized.includes("402") || normalized.includes("403")) {
    return "خدمة تخزين الصور غير متاحة حاليًا. تأكد من تفعيل Cloud Storage في مشروع Firebase وربط المشروع بخطة Blaze، ثم نشر قواعد Storage. إذا كان المشروع على Spark فلن يقبل Firebase Storage الرفع.";
  }
  if (normalized.includes("storage/unauthorized") || normalized.includes("permission-denied")) {
    return "لا يملك الحساب صلاحية رفع هذه الصورة. تأكد من تسجيل الدخول ونشر قواعد Storage الصحيحة.";
  }
  return `حاول مرة أخرى وتأكد من اتصال الإنترنت المستقر.\n\nرمز الخطأ: ${raw}`;
}

async function tryFirebaseUpload(uri: string, dest: UploadFolder, scopeId?: string): Promise<string | null> {
  const MAX_ATTEMPTS = 3;
  let lastErr: any = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const url = await uploadOnce(uri, dest, scopeId);
      lastUploadError = "";
      return url;
    } catch (err: any) {
      lastErr = err;
      console.warn(`[upload] attempt ${attempt}/${MAX_ATTEMPTS} failed:`, String(err?.code || err?.message || err));
      if (attempt < MAX_ATTEMPTS) {
        await sleep(1500 * attempt);
      }
    }
  }
  lastUploadError = String(lastErr?.code || lastErr?.message || lastErr || "unknown");
  console.warn("[upload] gave up after retries:", lastUploadError);
  return null;
}

async function toBase64(uri: string): Promise<string> {
  if (uri.startsWith("data:") || uri.startsWith("http://") || uri.startsWith("https://")) {
    return uri;
  }

  const ext = getExtension(uri);
  const mimeType = getMimeType(ext);

  try {
    if (Platform.OS === "web" && (uri.startsWith("blob:") || uri.startsWith("file:"))) {
      const res = await fetch(uri);
      const blob = await res.blob();
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return `data:${mimeType};base64,${base64}`;
  } catch {
    return uri;
  }
}

export class UploadFailedError extends Error {
  constructor() {
    super("upload_failed");
    this.name = "UploadFailedError";
  }
}

export async function persistImageUri(uri: string, dest: UploadFolder = "media", scopeId?: string): Promise<string> {
  if (!uri) return uri;

  if (
    uri.startsWith("https://firebasestorage.googleapis.com") ||
    uri.startsWith("https://storage.googleapis.com")
  ) {
    return uri;
  }

  const uploaded = await tryFirebaseUpload(uri, dest, scopeId);
  if (uploaded) return uploaded;

  // Videos are too large for base64 in Firestore (1MB doc limit). Fail loudly
  // instead of silently producing an unusable record.
  if (isVideoUri(uri)) {
    if (Platform.OS !== "web") {
      Alert.alert(
        "تعذّر رفع الفيديو",
        `حاول مرة أخرى. تأكد أن حجم الفيديو أقل من 100 ميجا وأنك متصل بإنترنت مستقر.\n\n${getUploadErrorMessage()}`
      );
    }
    throw new UploadFailedError();
  }

  // Private images (transfer proofs, return invoices): NEVER fall back to
  // base64 — a base64 photo easily exceeds Firestore's 1MB doc limit, so the
  // follow-up order write fails anyway and masks the real upload error. Fail
  // loudly with the actual reason instead.
  if (dest === "private") {
    Alert.alert(
      "تعذّر رفع الصورة",
      getUploadErrorMessage()
    );
    throw new UploadFailedError();
  }

  // Public media images: fall back to base64 so the user still has a usable preview locally.
  return toBase64(uri);
}

export async function persistImageUris(uris: string[], dest: UploadFolder = "media"): Promise<string[]> {
  return Promise.all(uris.map((u) => persistImageUri(u, dest)));
}
