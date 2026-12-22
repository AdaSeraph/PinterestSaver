export type OutputFormat = 'original' | 'png' | 'jpg'; // STRICTLY 3 values (R2)
export type DeliveryMode = 'sequential' | 'zip'; // R5
export type Locale = 'zh-CN' | 'en'; // R9 (default 'zh-CN')
export type PinIdKind = 'numeric' | 'obfuscated' | 'unknown';

export interface ParsedPinUrl {
  kind: PinIdKind;
  id: string;
  slug?: string;
  rawUrl: string;
}

export type PageKind = 'home' | 'board' | 'search' | 'profile' | 'pin' | 'explore' | 'unknown';
export type MediaKind = 'image' | 'gif' | 'animated_webp' | 'video';
export type PinType = 'image' | 'gif' | 'video' | 'carousel' | 'story';
export type ImageExtension = 'jpg' | 'png' | 'gif' | 'webp' | 'avif';

export type SniffedMime =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp'
  | 'image/avif'
  | 'video/mp4'
  | 'application/x-mpegurl'
  | 'unknown';

export interface AppConfig {
  schemaVersion: 1;
  outputFormat: OutputFormat; // default: 'original'
  deliveryMode: DeliveryMode; // default: 'sequential'
  skipSaved: boolean; // default: true
  filenameTemplate: string; // default: '{board}_{title}_{pinId}'
  language: Locale; // default: 'zh-CN'
  hotkeyEnabled: boolean; // default: true
  hotkey: string; // default: 's'
  fetchConcurrency: 1 | 2 | 3; // default: 2
  saveDelayMs: number; // default: 200
  jpegBackgroundHex: string; // default: '#FFFFFF'
  zipMemoryWarnBytes: number; // default: 500 * 1024 * 1024
}

export interface PageContext {
  kind: PageKind;
  sourceLabel: string;
  boardName?: string;
  sectionName?: string;
  pinId?: string;
  pinIdKind?: PinIdKind;
  hostname: string;
}

export interface PinSummary {
  pinId: string;
  pinIdKind: PinIdKind;
  title?: string;
  boardName?: string;
  author?: string;
  sourceLabel: string;
  thumbnailUrl?: string; // Used ONLY to derive hash path for /originals/ probe; NEVER downloaded
  mediaHint?: 'image' | 'gif' | 'video' | 'carousel' | 'story' | 'unknown';
  detailUrl?: string;
  inMoreIdeas?: boolean;
}

export interface ResolvedImageAsset {
  kind: 'image' | 'gif' | 'animated_webp';
  mediaIndex: number;
  totalMedia: number;
  mediaKey: string;
  originalUrl: string; // GUARANTEED verified by isGenuineOriginalImageUrl()
  width?: number;
  height?: number;
  mime: SniffedMime;
  ext: ImageExtension;
  bytes?: Uint8Array; // Retains verified bytes to avoid double-fetch
}

export interface ResolvedVideoAsset {
  kind: 'video';
  mediaIndex: number;
  totalMedia: number;
  mediaKey: string;
  streamType: 'mp4' | 'hls';
  url: string;
  width?: number;
  height?: number;
  durationMs?: number;
  mime: 'video/mp4' | 'application/x-mpegurl';
  ext: 'mp4';
}

export type ResolvedMediaAsset = ResolvedImageAsset | ResolvedVideoAsset;

export interface ResolvedPin {
  pinId: string;
  pinIdKind: PinIdKind;
  pinType: PinType;
  title?: string;
  boardName?: string;
  author?: string;
  sourceLabel: string;
  assets: ResolvedMediaAsset[];
}

export type SaverErrorCode =
  | 'ORIGINAL_NOT_FOUND'
  | 'HLS_ONLY_VIDEO'
  | 'API_ERROR'
  | 'NETWORK_ERROR'
  | 'INVALID_MEDIA_BYTES'
  | 'TRANSCODE_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'DOWNLOAD_NOT_WHITELISTED'
  | 'ABORTED';

export interface AttemptRecord {
  url: string;
  status?: number;
  contentType?: string;
  reason: string;
}

export interface SaverErrorDetails {
  attempts?: AttemptRecord[];
  hlsUrl?: string;
  cause?: unknown;
}

export class SaverError extends Error {
  readonly code: SaverErrorCode;
  readonly details?: SaverErrorDetails;

  constructor(code: SaverErrorCode, message: string, details?: SaverErrorDetails) {
    super(message);
    this.name = 'SaverError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, SaverError.prototype);
  }
}

export interface StorageAdapter {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, value: T): void;
  remove(key: string): void;
}

export interface HttpResponse<T = ArrayBuffer> {
  ok: boolean;
  status: number;
  url: string; // Final URL post-redirect
  headers: Record<string, string>; // Lowercased keys
  body: T;
}

export interface HttpClient {
  getText(url: string, signal?: AbortSignal): Promise<HttpResponse<string>>;
  getBytes(
    url: string,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<HttpResponse<Uint8Array>>;
  head(url: string, signal?: AbortSignal): Promise<HttpResponse<null>>;
}

export interface SavedPinRecord {
  pinId: string;
  savedAt: number;
  totalMedia: number;
  savedMediaKeys: string[];
  pinType?: PinType;
}

export type SavedStatus = 'none' | 'partial' | 'complete';

export type QueueItemStatus =
  | 'pending'
  | 'resolving'
  | 'downloading'
  | 'transcoding'
  | 'saving'
  | 'saved'
  | 'skipped'
  | 'hls_only'
  | 'failed'
  | 'cancelled';

export interface QueueItemState {
  id: string;
  pinId: string;
  mediaIndex?: number;
  totalMedia?: number;
  label: string;
  status: QueueItemStatus;
  progress: number; // 0..1
  filename?: string;
  errorCode?: SaverErrorCode;
  errorMessage?: string;
  hlsUrl?: string;
  attempts?: AttemptRecord[];
  notice?: string;
}

export interface ImageTranscoderAdapter {
  transcode(
    input: Uint8Array,
    sourceMime: 'image/jpeg' | 'image/png' | 'image/webp',
    target: 'png' | 'jpg',
    options: { jpegQuality: 1.0; backgroundHex: string },
  ): Promise<{ bytes: Uint8Array; mime: 'image/png' | 'image/jpeg'; ext: 'png' | 'jpg' }>;
}

export interface DownloadRequest {
  url?: string;
  blob?: Blob;
  bytes?: Uint8Array;
  mime: string;
  filename: string;
  saveAs?: boolean;
  signal?: AbortSignal;
}

export interface DownloadResult {
  via: 'gm_download' | 'anchor_blob';
  actualFilename: string;
  subfolderFlattened: boolean;
}

export interface DownloadAdapter {
  save(req: DownloadRequest): Promise<DownloadResult>;
}

// === Defensive Raw Pinterest JSON Shapes (for M2 extractors/interceptor/resolver) ===

export interface RawImageVariant {
  url?: string;
  width?: number;
  height?: number;
}

export interface RawVideoEntry {
  url?: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnail?: string;
  bitrate?: number;
  [key: string]: unknown;
}

export interface RawBoardRef {
  id?: string | number;
  name?: string | null;
  url?: string | null;
  section?: { id?: string | number; title?: string | null; slug?: string | null } | null;
  [key: string]: unknown;
}

export interface RawUserRef {
  id?: string | number;
  username?: string | null;
  full_name?: string | null;
  [key: string]: unknown;
}

export interface RawCarouselSlot {
  id?: string | number;
  title?: string | null;
  description?: string | null;
  images?: Record<string, RawImageVariant | undefined> | null;
  image_signature?: string | null;
  [key: string]: unknown;
}

export interface RawCarouselData {
  carousel_slots?: RawCarouselSlot[] | null;
  slots?: RawCarouselSlot[] | null;
  items?: RawCarouselSlot[] | null;
  [key: string]: unknown;
}

export interface RawStoryBlock {
  type?: string | null;
  block_type?: number | string | null;
  image?: {
    images?: Record<string, RawImageVariant | undefined> | null;
    [key: string]: unknown;
  } | null;
  images?: Record<string, RawImageVariant | undefined> | null;
  video?: {
    video_list?: Record<string, RawVideoEntry | undefined> | null;
    [key: string]: unknown;
  } | null;
  video_list?: Record<string, RawVideoEntry | undefined> | null;
  [key: string]: unknown;
}

export interface RawStoryPage {
  id?: string | number;
  blocks?: RawStoryBlock[] | null;
  image?: {
    images?: Record<string, RawImageVariant | undefined> | null;
    [key: string]: unknown;
  } | null;
  images?: Record<string, RawImageVariant | undefined> | null;
  video?: {
    video_list?: Record<string, RawVideoEntry | undefined> | null;
    [key: string]: unknown;
  } | null;
  videos?: {
    video_list?: Record<string, RawVideoEntry | undefined> | null;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface RawStoryPinData {
  id?: string | number;
  pages?: RawStoryPage[] | null;
  [key: string]: unknown;
}

export interface RawEmbedData {
  type?: string | null;
  src?: string | null;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface RawPinData {
  id?: string | number;
  title?: string | null;
  grid_title?: string | null;
  seo_title?: string | null;
  description?: string | null;
  description_html?: string | null;
  grid_description?: string | null;
  seo_description?: string | null;
  alt_text?: string | null;
  auto_alt_text?: string | null;
  closeup_unified_description?: string | null;
  dominant_color?: string | null;
  image_signature?: string | null;
  link?: string | null;
  domain?: string | null;
  created_at?: string | null;
  board?: RawBoardRef | null;
  pinner?: RawUserRef | null;
  native_creator?: RawUserRef | null;
  images?: Record<string, RawImageVariant | undefined> | null;
  videos?: {
    video_list?: Record<string, RawVideoEntry | undefined> | null;
    [key: string]: unknown;
  } | null;
  video_list?: Record<string, RawVideoEntry | undefined> | null;
  carousel_data?: RawCarouselData | null;
  story_pin_data?: RawStoryPinData | null;
  embed?: RawEmbedData | null;
  is_gif?: boolean | null;
  is_video?: boolean | null;
  [key: string]: unknown;
}
