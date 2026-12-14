import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from './db/db';
import { consentRecords } from './db/schema';

export interface ConsentRecordDraft {
  id: string;
  // Spec 103 — exactamente un ancla: productor o encuesta. `sessionId` (sesión
  // de campaña) solo existe en constancias heredadas, anteriores a la etapa C del
  // spec 104: ya no se escribe (ver SyncQueueService.processConsentEntry).
  sessionId?: string;
  farmerId?: string;
  surveyId?: string;
  consentDocumentId: string;
  respondentName?: string;
  acceptedDataProcessing: boolean;
  acceptedPhoto: boolean;
  acceptedAudio: boolean;
  acceptedVideo: boolean;
  acceptedFollowUpContact: boolean;
  acceptedAt: Date;
  status: 'pending' | 'synced' | 'failed';
  createdAt: Date;
}

function mapRow(row: typeof consentRecords.$inferSelect): ConsentRecordDraft {
  return {
    id: row.id,
    sessionId: row.sessionId ?? undefined,
    farmerId: row.farmerId ?? undefined,
    surveyId: row.surveyId ?? undefined,
    consentDocumentId: row.consentDocumentId,
    respondentName: row.respondentName ?? undefined,
    acceptedDataProcessing: row.acceptedDataProcessing,
    acceptedPhoto: row.acceptedPhoto,
    acceptedAudio: row.acceptedAudio,
    acceptedVideo: row.acceptedVideo,
    acceptedFollowUpContact: row.acceptedFollowUpContact,
    acceptedAt: row.acceptedAt,
    status: row.status,
    createdAt: row.createdAt,
  };
}

export const consentRecordStore = {
  async save(draft: ConsentRecordDraft): Promise<void> {
    await db.insert(consentRecords).values({
      ...draft,
      sessionId: draft.sessionId ?? null,
      farmerId: draft.farmerId ?? null,
      surveyId: draft.surveyId ?? null,
    });
  },

  async get(id: string): Promise<ConsentRecordDraft | null> {
    const row = await db.select().from(consentRecords).where(eq(consentRecords.id, id)).get();
    return row ? mapRow(row) : null;
  },

  /** Spec 103 — constancia más reciente anclada a un productor. */
  async getByFarmerId(farmerId: string): Promise<ConsentRecordDraft | null> {
    const row = await db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.farmerId, farmerId))
      .orderBy(desc(consentRecords.createdAt))
      .get();
    return row ? mapRow(row) : null;
  },

  /** Spec 103 — constancia más reciente anclada a una encuesta (S_REG de un productor nuevo). */
  async getBySurveyId(surveyId: string): Promise<ConsentRecordDraft | null> {
    const row = await db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.surveyId, surveyId))
      .orderBy(desc(consentRecords.createdAt))
      .get();
    return row ? mapRow(row) : null;
  },

  /**
   * Spec 103 — constancias pendientes ancladas a una encuesta (alta de productor
   * nuevo). Las usa `sweepRegistrationConsents` para encolar las que se quedaron
   * sin entrar a la cola.
   */
  async listPendingSurveyAnchored(): Promise<ConsentRecordDraft[]> {
    const rows = await db
      .select()
      .from(consentRecords)
      .where(
        and(
          eq(consentRecords.status, 'pending'),
          isNotNull(consentRecords.surveyId),
          isNull(consentRecords.sessionId),
        ),
      )
      .all();
    return rows.map(mapRow);
  },

  /** Spec 103 — remapea el productor provisional al real en las constancias. */
  async remapFarmer(localFarmerId: string, realFarmerId: string): Promise<void> {
    await db
      .update(consentRecords)
      .set({ farmerId: realFarmerId })
      .where(eq(consentRecords.farmerId, localFarmerId));
  },

  async markSynced(id: string): Promise<void> {
    await db.update(consentRecords).set({ status: 'synced' }).where(eq(consentRecords.id, id));
  },

  async markFailed(id: string): Promise<void> {
    await db.update(consentRecords).set({ status: 'failed' }).where(eq(consentRecords.id, id));
  },
};
