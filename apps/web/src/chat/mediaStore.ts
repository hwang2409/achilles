import { ContentReadError, type ZetaClient } from "@fulcrum/zeta";
import { CONTENT_READ_FEATURE, supportsFeature } from "../zeta/connection";

// Zeta's own send cap is 512 KiB; only images from other clients can reach this limit.
const HISTORY_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** Read a negotiated history handle; the transcript can map `not_available` to its missing-media state. */
export const historyImageLoader = (client: ZetaClient | null) => client && supportsFeature(client, CONTENT_READ_FEATURE)
  ? (handle: string, signal: AbortSignal) => client.readContent(handle, { signal, maxBytes: HISTORY_IMAGE_MAX_BYTES })
    .catch((error: unknown) => { throw error instanceof ContentReadError ? Object.assign(error, { code: error.kind }) : error; })
  : undefined;
