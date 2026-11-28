export interface Env {
  PDF_BUCKET: R2Bucket;
  API_KEY?: string;
  SIGNING_KEY?: string;
  SIGNED_URL_TTL?: string;
  MAX_FETCH_BYTES?: string;
  FETCH_TIMEOUT_MS?: string;
  /** Optional Cloudflare Images binding: previews and JPEG conversion in /pdf/images. */
  IMAGES?: ImagesBinding;
}
