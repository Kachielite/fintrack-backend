import { inject, injectable } from 'tsyringe';
import { and, eq, gt, lte } from 'drizzle-orm';
import Database from '@/common/lib/database';
import { AuthProviderSchema, AuthSessionSchema } from './auth.schema';
import { IAuthProvider, ICreateAuthProvider, ICreateAuthSession, IFindAuthProvider } from './auth.interface';
import { AuthProviderEnum } from './auth.enum';

export interface IAuthRepository {
  createAuthProvider(data: ICreateAuthProvider): Promise<IAuthProvider>;
  findAuthProvider(data: IFindAuthProvider): Promise<IAuthProvider | null>;
  createSession(data: ICreateAuthSession): Promise<void>;
  hasLiveSession(userId: number, tokenHash: string): Promise<boolean>;
  deleteSession(userId: number, sessionId: string): Promise<void>;
}

@injectable()
class AuthRepositoryImpl implements IAuthRepository {
  constructor(@inject(Database) private db: Database) {}

  async createAuthProvider(data: ICreateAuthProvider): Promise<IAuthProvider> {
    const [row] = await this.db.client
      .insert(AuthProviderSchema)
      .values({
        userId: data.userId,
        provider: data.provider,
        providerUserId: data.providerUserId,
      })
      .returning();
    return row as IAuthProvider;
  }

  async findAuthProvider({ provider, providerUserId }: IFindAuthProvider): Promise<IAuthProvider | null> {
    const rows = await this.db.client
      .select()
      .from(AuthProviderSchema)
      .where(
        and(
          eq(AuthProviderSchema.provider, provider),
          eq(AuthProviderSchema.providerUserId, providerUserId),
        ),
      )
      .limit(1);
    return (rows[0] as IAuthProvider) ?? null;
  }

  async createSession(data: ICreateAuthSession): Promise<void> {
    // Clear out this user's expired sessions here, so the table needs no cleanup job.
    await this.db.client
      .delete(AuthSessionSchema)
      .where(and(eq(AuthSessionSchema.userId, data.userId), lte(AuthSessionSchema.expiresAt, new Date())));
    await this.db.client.insert(AuthSessionSchema).values(data);
  }

  async hasLiveSession(userId: number, tokenHash: string): Promise<boolean> {
    const rows = await this.db.client
      .select({ id: AuthSessionSchema.id })
      .from(AuthSessionSchema)
      .where(
        and(
          eq(AuthSessionSchema.userId, userId),
          eq(AuthSessionSchema.tokenHash, tokenHash),
          gt(AuthSessionSchema.expiresAt, new Date()),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async deleteSession(userId: number, sessionId: string): Promise<void> {
    await this.db.client
      .delete(AuthSessionSchema)
      .where(and(eq(AuthSessionSchema.userId, userId), eq(AuthSessionSchema.id, sessionId)));
  }
}

export default AuthRepositoryImpl;
