export type NotificationType =
  | 'sync_complete'
  | 'new_transaction'
  | 'sync_skipped'
  | 'sync_failed'
  | 'sync_paused'
  | 'insight_generated'
  | 'budget_warning'
  | 'budget_exceeded'
  | 'iris_ready'
  | 'transfer_scan_complete'
  | 'transfer_scan_failed'
  | 'import_complete'
  | 'import_failed';

export interface INotification {
  id: number;
  userId: number;
  type: NotificationType;
  title: string;
  body: string;
  data: string | null; // JSON string
  readAt: Date | null;
  createdAt: Date;
}

export interface ICreateNotification {
  userId: number;
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface IDeviceToken {
  id: number;
  userId: number;
  playerId: string;
  platform: string | null;
  createdAt: Date;
}
