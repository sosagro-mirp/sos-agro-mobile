import { eq } from 'drizzle-orm';
import { db } from './db/db';
import { pendingSessions } from './db/schema';

// Spec 104 (etapa C) — las sesiones de campaña se retiraron. La tabla
// `pending_sessions` se conserva sin escritura (DH8-10): solo se lee para
// reconocer el productor de una sesión heredada (ver
// `sync/legacyCampaignIngest.ts`) y para el marcador de colisión pendiente
// (`lib/resolveResumeSessionId.ts`).

export type PendingSessionStatus = 'pending' | 'resolved' | 'failed';

export interface PendingSessionEntry {
  localSessionId: string;
  campaignId: string;
  farmerId?: string;
  userId?: string;
  realSessionId?: string;
  status: PendingSessionStatus;
  createdAt: Date;
  resolvedAt?: Date;
}

function mapRow(row: typeof pendingSessions.$inferSelect): PendingSessionEntry {
  return {
    localSessionId: row.localSessionId,
    campaignId: row.campaignId,
    farmerId: row.farmerId ?? undefined,
    userId: row.userId ?? undefined,
    realSessionId: row.realSessionId ?? undefined,
    status: row.status as PendingSessionStatus,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt ?? undefined,
  };
}

export const pendingSessionStorage = {
  async getByLocal(localSessionId: string): Promise<PendingSessionEntry | null> {
    const row = await db
      .select()
      .from(pendingSessions)
      .where(eq(pendingSessions.localSessionId, localSessionId))
      .get();
    return row ? mapRow(row) : null;
  },
};
