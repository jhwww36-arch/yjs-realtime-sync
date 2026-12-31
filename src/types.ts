export interface YjsSyncSettings {
  serverUrl: string;
  token: string;
  deviceName: string;
  enabled: boolean;
  ignorePatterns: string;
  maxAttachmentMB: number;
}

export const DEFAULT_SETTINGS: YjsSyncSettings = {
  serverUrl: "",
  token: "",
  deviceName: "",
  enabled: true,
  ignorePatterns: "",
  maxAttachmentMB: 50,
};

export interface VaultFileMeta {
  id: string;
  path: string;
  kind: "markdown" | "binary";
  hash?: string;
  size?: number;
  deleted: boolean;
  updatedAt: number;
  editedBy: string;
}

export type SyncConnectionState = "disconnected" | "connecting" | "connected" | "syncing" | "error";

export interface SyncHealthSnapshot {
  state: SyncConnectionState;
  lastSyncedAt: number;
  activeDocs: number;
  trackedFiles: number;
  pendingJobs: number;
  conflictCount: number;
  lastError: string;
}
