import { inject, injectable } from 'tsyringe';
import { and, eq } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { BankSchema } from '@/modules/bank/bank.schema';
import { TrackedSenderSchema } from './tracked-sender.schema';
import { ICreateTrackedSender, ITrackedSender, ITrackedSenderWithBank } from './tracked-sender.interface';

export interface ITrackedSenderRepository {
  findAllByUser(userId: number): Promise<ITrackedSenderWithBank[]>;
  findEnabledByUser(userId: number): Promise<ITrackedSender[]>;
  findById(id: number, userId: number): Promise<ITrackedSender | null>;
  /** Inserts, or returns the existing row for the same user and sender (re-enabling it). */
  upsert(data: ICreateTrackedSender): Promise<ITrackedSender>;
  setEnabled(id: number, userId: number, enabled: boolean): Promise<ITrackedSender | null>;
  delete(id: number, userId: number): Promise<boolean>;
  deleteByBank(userId: number, bankId: number): Promise<number>;
}

@injectable()
class TrackedSenderRepositoryImpl implements ITrackedSenderRepository {
  constructor(@inject(Database) private db: Database) {}

  async findAllByUser(userId: number): Promise<ITrackedSenderWithBank[]> {
    const rows = await this.db.client
      .select({
        sender: TrackedSenderSchema,
        bankName: BankSchema.name,
        bankLogoUrl: BankSchema.logoUrl,
      })
      .from(TrackedSenderSchema)
      .leftJoin(BankSchema, eq(TrackedSenderSchema.bankId, BankSchema.id))
      .where(eq(TrackedSenderSchema.userId, userId))
      .orderBy(TrackedSenderSchema.createdAt);
    return rows.map((r) => ({
      ...(r.sender as ITrackedSender),
      bankName: r.bankName ?? null,
      bankLogoUrl: r.bankLogoUrl ?? null,
    }));
  }

  async findEnabledByUser(userId: number): Promise<ITrackedSender[]> {
    return (await this.db.client
      .select()
      .from(TrackedSenderSchema)
      .where(and(eq(TrackedSenderSchema.userId, userId), eq(TrackedSenderSchema.enabled, true)))) as ITrackedSender[];
  }

  async findById(id: number, userId: number): Promise<ITrackedSender | null> {
    const rows = await this.db.client
      .select()
      .from(TrackedSenderSchema)
      .where(and(eq(TrackedSenderSchema.id, id), eq(TrackedSenderSchema.userId, userId)))
      .limit(1);
    return (rows[0] as ITrackedSender) ?? null;
  }

  async upsert(data: ICreateTrackedSender): Promise<ITrackedSender> {
    const [row] = await this.db.client
      .insert(TrackedSenderSchema)
      .values({ userId: data.userId, bankId: data.bankId, sender: data.sender, source: data.source })
      .onConflictDoUpdate({
        target: [TrackedSenderSchema.userId, TrackedSenderSchema.sender],
        set: { enabled: true, updatedAt: new Date() },
      })
      .returning();
    return row as ITrackedSender;
  }

  async setEnabled(id: number, userId: number, enabled: boolean): Promise<ITrackedSender | null> {
    const [row] = await this.db.client
      .update(TrackedSenderSchema)
      .set({ enabled, updatedAt: new Date() })
      .where(and(eq(TrackedSenderSchema.id, id), eq(TrackedSenderSchema.userId, userId)))
      .returning();
    return (row as ITrackedSender) ?? null;
  }

  async delete(id: number, userId: number): Promise<boolean> {
    const rows = await this.db.client
      .delete(TrackedSenderSchema)
      .where(and(eq(TrackedSenderSchema.id, id), eq(TrackedSenderSchema.userId, userId)))
      .returning({ id: TrackedSenderSchema.id });
    return rows.length > 0;
  }

  async deleteByBank(userId: number, bankId: number): Promise<number> {
    const rows = await this.db.client
      .delete(TrackedSenderSchema)
      .where(and(eq(TrackedSenderSchema.userId, userId), eq(TrackedSenderSchema.bankId, bankId)))
      .returning({ id: TrackedSenderSchema.id });
    return rows.length;
  }
}

export default TrackedSenderRepositoryImpl;
