export type TrackedSenderSource = 'picked' | 'manual' | 'discovered';

export interface ITrackedSender {
  id: number;
  userId: number;
  bankId: number | null;
  sender: string;
  source: TrackedSenderSource;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ITrackedSenderWithBank extends ITrackedSender {
  bankName: string | null;
  bankLogoUrl: string | null;
}

export interface ICreateTrackedSender {
  userId: number;
  bankId: number | null;
  sender: string;
  source: TrackedSenderSource;
}
