import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '../storage/db/db';
import { pendingSessions, surveys } from '../storage/db/schema';
import { isLocalId } from '../lib/isLocalId';

/**
 * Spec 104 (etapa C) — ingesta de datos heredados de campañas.
 *
 * El backend ya no acepta `campaignSessionId` en `POST /surveys` ni `sessionId`
 * en `POST /consents` (400), y `skip-step` y `campaign-sessions` dejaron de
 * existir (404). Las encuestas, constancias y saltos de paso que una tableta
 * capturó por campañas y aún no sincronizó siguen en SQLite con ese id de
 * sesión (local o real). Este módulo decide qué hacer con ellos:
 *
 *   - Encuestas: se envían sin la sesión, ancladas al productor del borrador o,
 *     si el borrador no lo tiene, al productor de su sesión (`findLegacySessionFarmerId`).
 *   - Constancias ancladas a una sesión: se envían ancladas al productor de la
 *     sesión. Sin productor conocido quedan en `failed_validation` con un
 *     mensaje explícito (`LEGACY_CONSENT_WITHOUT_FARMER`).
 *   - Saltos de paso: no hay nada que enviar; quedan en `failed_validation` con
 *     un mensaje explícito (`LEGACY_SKIP_STEP_RETIRED`).
 *
 * Las tablas `pending_sessions` y `surveys.campaign_session_id` se conservan sin
 * escritura (DH8-10): aquí solo se leen.
 */

export const LEGACY_SKIP_STEP_RETIRED =
  'Salto de paso de una campaña: las campañas se retiraron y el servidor ya no recibe saltos de paso. ' +
  'No hay respuestas que enviar; no se pierde ningún dato.';

export const LEGACY_CONSENT_WITHOUT_FARMER =
  'Consentimiento registrado en una campaña sin productor identificado: las campañas se retiraron ' +
  'y el servidor ya no lo recibe anclado a la sesión. Regístralo de nuevo desde la ficha del productor.';

/**
 * Productor de una sesión de campaña heredada (id local o real), leído solo de
 * SQLite: de la fila de `pending_sessions` (si la sesión se abrió sin conexión)
 * y de las encuestas de esa misma sesión que ya tienen productor. Prefiere un
 * id real; si solo hay uno provisional (`local_farmer_…`) lo devuelve igual, y
 * el llamador decide (ver `resolveDraftFarmerId`). `null` si no hay ninguno.
 */
export async function findLegacySessionFarmerId(sessionId: string): Promise<string | null> {
  const session = await db
    .select()
    .from(pendingSessions)
    .where(or(eq(pendingSessions.localSessionId, sessionId), eq(pendingSessions.realSessionId, sessionId)))
    .get();

  const sessionIds = new Set<string>([sessionId]);
  if (session) {
    sessionIds.add(session.localSessionId);
    if (session.realSessionId) sessionIds.add(session.realSessionId);
  }

  const rows = await db
    .select({ farmerId: surveys.farmerId })
    .from(surveys)
    .where(and(inArray(surveys.campaignSessionId, [...sessionIds]), isNotNull(surveys.farmerId)))
    .all();

  const candidates = [...rows.map((r) => r.farmerId), session?.farmerId ?? null].filter(
    (id): id is string => !!id,
  );
  return candidates.find((id) => !isLocalId(id)) ?? candidates[0] ?? null;
}
