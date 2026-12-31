import { requestUrl, type RequestUrlResponse } from "obsidian";

const CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB chunks prevent proxy HTTP/2 resets on large attachments
const REQUEST_TIMEOUT_MS = 25_000;

export interface ServerStatusResponse {
  ok?: boolean;
  store?: {
    documentCount?: number;
  };
  blobs?: {
    blobCount?: number;
  };
  memoryRssMB?: number;
  error?: string;
}

export interface ServerExportResponse {
  ok?: boolean;
  stats?: {
    notes?: number;
    gitPushed?: boolean;
  };
  error?: string;
}

function extractErrorMessage(res: RequestUrlResponse): string {
  try {
    const body = res.json as { error?: unknown } | null | undefined;
    return typeof body?.error === "string" ? body.error : "";
  } catch {
    return "";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

export class BlobClient {
  constructor(
    private getBaseHttpUrl: () => string,
    private getToken: () => string
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.getToken()}`,
      ...extra,
    };
  }

  async exists(hash: string): Promise<boolean> {
    const res = await withTimeout(
      requestUrl({
        url: `${this.getBaseHttpUrl()}/blobs/${hash}`,
        method: "HEAD",
        headers: this.headers(),
        throw: false,
      }),
      REQUEST_TIMEOUT_MS,
      "Blob HEAD"
    );
    return res.status === 200;
  }

  async upload(hash: string, buffer: ArrayBuffer): Promise<void> {
    if (await this.exists(hash)) {
      return;
    }

    // Small attachments (<= 1 MB): single direct PUT
    if (buffer.byteLength <= CHUNK_SIZE_BYTES) {
      const res = await withTimeout(
        requestUrl({
          url: `${this.getBaseHttpUrl()}/blobs/${hash}`,
          method: "PUT",
          headers: this.headers({ "Content-Type": "application/octet-stream" }),
          body: buffer,
          throw: false,
        }),
        REQUEST_TIMEOUT_MS,
        "Blob PUT"
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Blob upload failed (HTTP ${res.status}): ${extractErrorMessage(res)}`);
      }
      return;
    }

    // Large attachments (> 1 MB): reliable 1 MB chunked upload with retry
    const totalChunks = Math.ceil(buffer.byteLength / CHUNK_SIZE_BYTES);
    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE_BYTES;
      const end = Math.min(buffer.byteLength, start + CHUNK_SIZE_BYTES);
      const slice = buffer.slice(start, end);

      let uploaded = false;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await withTimeout(
            requestUrl({
              url: `${this.getBaseHttpUrl()}/blobs/${hash}/chunk/${i}`,
              method: "PUT",
              headers: this.headers({ "Content-Type": "application/octet-stream" }),
              body: slice,
              throw: false,
            }),
            REQUEST_TIMEOUT_MS,
            `Blob chunk ${i + 1}/${totalChunks}`
          );
          if (res.status >= 200 && res.status < 300) {
            uploaded = true;
            break;
          }
          lastErr = new Error(`Chunk ${i} HTTP ${res.status}`);
        } catch (err: unknown) {
          lastErr = err;
        }
      }
      if (!uploaded) {
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      }
    }

    const commitRes = await withTimeout(
      requestUrl({
        url: `${this.getBaseHttpUrl()}/blobs/${hash}/commit`,
        method: "POST",
        headers: this.headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ totalChunks }),
        throw: false,
      }),
      REQUEST_TIMEOUT_MS,
      "Blob commit"
    );
    if (commitRes.status < 200 || commitRes.status >= 300) {
      throw new Error(
        `Blob commit failed (HTTP ${commitRes.status}): ${extractErrorMessage(commitRes)}`
      );
    }
  }

  async download(hash: string): Promise<ArrayBuffer> {
    const res = await withTimeout(
      requestUrl({
        url: `${this.getBaseHttpUrl()}/blobs/${hash}`,
        method: "GET",
        headers: this.headers(),
        throw: false,
      }),
      60_000,
      "Blob GET"
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Blob download failed (HTTP ${res.status})`);
    }
    return res.arrayBuffer;
  }

  async fetchStatus(): Promise<ServerStatusResponse> {
    const res = await withTimeout(
      requestUrl({
        url: `${this.getBaseHttpUrl()}/status`,
        method: "GET",
        headers: this.headers(),
        throw: false,
      }),
      REQUEST_TIMEOUT_MS,
      "Server status"
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Server status failed (HTTP ${res.status}): ${extractErrorMessage(res)}`);
    }
    return res.json as ServerStatusResponse;
  }

  async triggerExport(): Promise<ServerExportResponse> {
    const res = await withTimeout(
      requestUrl({
        url: `${this.getBaseHttpUrl()}/admin/export`,
        method: "POST",
        headers: this.headers(),
        throw: false,
      }),
      60_000,
      "Server export"
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Export failed (HTTP ${res.status}): ${extractErrorMessage(res)}`);
    }
    return res.json as ServerExportResponse;
  }
}
