import { z } from 'zod';

export const PickBanksSchema = z.object({
  bank_ids: z.array(z.number().int().positive()).min(1).max(20),
});
export type PickBanksDTO = z.infer<typeof PickBanksSchema>;

export const AddSenderSchema = z.object({
  sender: z.string().min(3).max(254),
  bank_id: z.number().int().positive().optional(),
});
export type AddSenderDTO = z.infer<typeof AddSenderSchema>;

export const UpdateSenderSchema = z.object({
  enabled: z.boolean(),
});
export type UpdateSenderDTO = z.infer<typeof UpdateSenderSchema>;

export interface TrackedSenderResponseDTO {
  id: number;
  sender: string;
  bank_id: number | null;
  bank_name: string | null;
  bank_logo_url: string | null;
  source: string;
  enabled: boolean;
  created_at: Date;
}
