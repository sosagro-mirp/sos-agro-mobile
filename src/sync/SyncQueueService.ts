import { eq } from 'drizzle-orm';
import { db } from '../storage/db/db';
import { surveys } from '../storage/db/schema';
import { syncQueueStorage, type SyncQueueEntry } from '../storage/syncQueue';
import { surveyDraftStore } from '../storage/surveyDraftStore';
import { farmerCacheStorage } from '../storage/farmerCache';
import { instrumentCacheStorage } from '../storage/instrumentCache';
import { submitResponsesBatch } from '../api/responses';
import { createSurvey, getSurveyExtraction, markSurveyAsSynced } from '../api/surveys';
import { extractFarmer, DocumentIdCollisionError } from '../api/farmers';
import { interpretExtraction } from '../lib/interpretExtraction';
import { cacheFarmerIdentity, type FarmerIdentity } from '../lib/cacheFarmerIdentity';
import { buildResponsesPayload } from '../lib/buildResponsesPayload';
import { flattenSections } from '../lib/flattenSections';
import { findIncompleteNumericUnitAnswers } from '../lib/findIncompleteNumericUnitAnswers';
import { discardedAnswersStorage } from '../storage/discardedAnswersStorage';
import { isLocalId } from '../lib/isLocalId';
import { useSyncStatusStore } from '../store/useSyncStatusStore';
import { NetworkError, httpClient, type RequestOptions } from '../api/httpClient';
import { secureStorage } from '../storage/secureStorage';
import { planOwnerSync } from '../lib/planOwnerSync';
import { resolveSyncErrorAction } from '../lib/syncErrorAction';
import { useAuthStore } from '../store/useAuthStore';
import { resolveDraftFarmerId } from './resolveDraftFarmerId';
import { endpoints } from '../api/endpoints';
import { logger } from '../lib/logger';
import { captureError } from '../lib/sentry';
import { MediaUploadService } from './MediaUploadService';
import { changeRequestStorage } from '../storage/changeRequestStorage';
import { postChangeRequest, fetchMyResolved } from '../api/changeRequests';
import { useChangeRequestStore } from '../store/useChangeRequestStore';
import { farmPlotStore } from '../storage/farmPlotStore';
import { createFarmPlot } from '../api/farmPlots';
import { consentRecordStore } from '../storage/consentRecordStore';
import { sweepRegistrationConsents } from '../lib/registrationConsentSweep';
import { shouldRefreshCoverageAfterRun } from '../lib/shouldRefreshCoverageAfterRun';
import { submitConsent } from '../api/consents';
import {
  findLegacySessionFarmerId,
  LEGACY_CONSENT_WITHOUT_FARMER,
  LEGACY_SKIP_STEP_RETIRED,
} from './legacyCampaignIngest';
import { resolveRegistrationFlowCode } from '../lib/instrumentCodeAliases';
import { isAnchorComplete } from '../lib/surveyAnchor';
import { resolveConsentAnchorForSync, buildAnchoredConsentPayload } from '../lib/consentAnchor';
import { coverageCacheStorage } from '../storage/coverageCache';

const MAX_CONSECUTIVE_NETWORK_FAILURES = 5;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

class SyncQueueServiceClass {
  private isProcessing = false;
  private consecutiveNetworkFailures = 0;
  // Spec 86 (D5) — un 401 corta el grupo del dueño afectado; un 429 corta la
  // corrida completa. Ninguno marca ítems como fallidos ni suma intentos.
  private stopOwnerGroup = false;
  private stopRun = false;
  // Token con el que cada dueño recibió un 401 en esta sesión de la app: el
  // dueño espera ("Esperando que {Nombre} ingrese con conexión") mientras su
  // token guardado siga siendo ese mismo. Al reingresar, el token cambia.
  private readonly failedTokens = new Map<string, string>();
  // Spec 86 — ¿hay token del usuario activo? Sin él, los pasos auxiliares que
  // salen con la sesión activa (dueño `null`) no envían nada (CA-17).
  private hasActiveToken = false;

  private authArgs(entry: { authToken?: string }): [RequestOptions] | [] {
    return entry.authToken ? [{ authToken: entry.authToken }] : [];
  }

  // Spec 103 (auditoría 80, M1) — pendientes de la cola completa (todos los dueños).
  // `null` si no se pudo contar: la corrida no refresca la foto y sigue igual.
  private async countAllPending(): Promise<number | null> {
    try {
      const count = await syncQueueStorage.countPending();
      return typeof count === 'number' ? count : null;
    } catch {
      return null;
    }
  }

  private async tokenFor(ownerUserId: string | null | undefined): Promise<string | null> {
    if (!ownerUserId) return null;
    try {
      return (await secureStorage.getTokenFor(ownerUserId)) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Spec 86 (D5): 401 (`retry_auth`) y 429 (`retry_transient`) devuelven el
   * ítem a pendiente sin sumar intentos. Devuelve `true` si el error se
   * absorbió aquí y el llamador debe cortar.
   */
  private async deferOnAuthOrRateLimit(entry: SyncQueueEntry, error: unknown): Promise<boolean> {
    const action = resolveSyncErrorAction(error);
    if (action !== 'retry_auth' && action !== 'retry_transient') return false;

    logger.warn(
      `[Sync] ${action === 'retry_auth' ? '401' : '429'} for entry ${entry.id} — leaving pending`,
    );
    await syncQueueStorage.resetInFlightToRetryById(entry.id);

    if (action === 'retry_auth') {
      this.stopOwnerGroup = true;
      if (entry.ownerUserId) {
        const failed = entry.authToken ?? (await this.tokenFor(entry.ownerUserId));
        if (failed) this.failedTokens.set(entry.ownerUserId, failed);
      }
    } else {
      this.stopRun = true;
    }
    return true;
  }
  // Spec 91 — corrección de auditoría (docs/reports/auditorias/45-…):
  // `surveyId`s que un `processSurveyNow()` interactivo tiene genuinamente
  // en vuelo ahora mismo, más allá de si el orquestador que lo llamó ya dejó
  // de esperar (su `withTimeout()` no cancela esta promesa). Se usa para que
  // el `resetInFlightToRetry()` global de `processAll()` no le quite la
  // entrada a un envío que sigue en curso.
  private interactiveInFlightSurveyIds = new Set<string>();

  async processAll(): Promise<void> {
    if (this.isProcessing) return;
    if (this.consecutiveNetworkFailures >= MAX_CONSECUTIVE_NETWORK_FAILURES) return;

    // Spec 88, criterio 8 — sin token no se procesa nada. `NetworkMonitor`,
    // `checkAndSync()` y `BackgroundSync` arrancan haya sesión o no: al abrir
    // la app, el sync corría antes de que `restoreSession()` hidratara el
    // token, el servidor respondía 401 y ese 401 condenaba la sesión de
    // campaña y, con ella, todas sus encuestas. Esperar a que haya sesión no
    // pierde nada: la cola es persistente y se procesa en la siguiente corrida.
    if (!useAuthStore.getState().token) {
      logger.info('[Sync] sin sesión iniciada, no se procesa la cola');
      return;
    }

    this.isProcessing = true;
    const { setSyncingId, markSyncCompleted, refreshPendingCount } =
      useSyncStatusStore.getState();

    try {
      this.stopOwnerGroup = false;
      this.stopRun = false;

      // Spec 86 (D6, CA-16/17): qué dueños se procesan y con qué token. Sin
      // ningún token usable no se envía nada — antes, cerrar sesión con
      // pendientes hacía que todo saliera sin Authorization y terminara en
      // `failed_validation`.
      const activeUserId = (await secureStorage.getActiveUserId().catch(() => null)) ?? null;
      const owners = await syncQueueStorage.listPendingOwners();
      const tokens: Record<string, string | null> = {};
      for (const id of [...owners, activeUserId]) {
        if (id && !(id in tokens)) tokens[id] = await this.tokenFor(id);
      }
      const reauthRequired = new Set(
        [...this.failedTokens].filter(([id, tk]) => tokens[id] === tk).map(([id]) => id),
      );
      const plan = planOwnerSync({ owners, tokens, reauthRequired, activeUserId });
      this.hasActiveToken = !!(activeUserId && tokens[activeUserId]);
      // CA-17: sin ningún token usable (ni de dueños con pendientes ni de la
      // sesión activa) no se emite ningún request, tampoco los auxiliares.
      const canSendAnything = plan.toProcess.length > 0 || this.hasActiveToken;
      if (plan.waiting.length > 0) {
        logger.info(`[Sync] waiting for owner(s) to sign in online: ${plan.waiting.join(', ')}`);
      }

      // Flush pending change requests before processing surveys.
      try {
        if (canSendAnything) await this.flushPendingChangeRequests();
      } catch (err) {
        logger.error('[Sync] flushPendingChangeRequests failed, continuing anyway', err);
      }

      // Spec 103 (auditoría 80, M2) — constancias del alta de un productor nuevo que
      // quedaron sin encolar (registro sin cerrar en la app o S_REG descartado).
      try {
        if (canSendAnything) {
          const swept = await sweepRegistrationConsents();
          if (swept.enqueued.length > 0 || swept.discarded.length > 0) {
            logger.info(
              `[Sync] constancias de alta recuperadas: ${swept.enqueued.length} encoladas, ${swept.discarded.length} descartadas`,
            );
          }
        }
      } catch (err) {
        logger.error('[Sync] sweepRegistrationConsents failed, continuing anyway', err);
      }

      // Spec 88 — una entrada por corrida. Una entrada aplazada (p. ej. una
      // constancia cuya encuesta ancla aún no existe) vuelve a `pending`, así
      // que sin esta lista el bucle la recibiría de nuevo en el siguiente `dequeueNextPending()` y
      // giraría indefinidamente, bloqueando el hilo de JS. Se detectó
      // congelando la app en la ronda manual del test-088 (y de nuevo en la del
      // test-086, al combinarse con el bucle por dueño).
      const yaAtendidas: string[] = [];
      // Spec 103 (DM4) — la foto de cobertura solo se refresca si la corrida sacó algo de la cola.
      // Auditoría 80 (M1): se cuenta directo en la cola y para todos los dueños; el
      // `pendingCount` del store no se actualiza al encolar y solo cuenta al usuario activo.
      const pendingBefore = await this.countAllPending();
      for (const { ownerUserId, token } of plan.toProcess) {
        if (this.stopRun) break;
        this.stopOwnerGroup = false;

        let entry = await syncQueueStorage.dequeueNextPending(yaAtendidas, ownerUserId);
        while (entry) {
          setSyncingId(entry.id);
          yaAtendidas.push(entry.id);
          await this.processEntry(
            entry,
            false,
            // M3 (auditoría 44): siempre el token del dueño, aunque sea el activo —
            // si otro encuestador entra a mitad de la corrida, los ítems que
            // quedan no deben salir con su token.
            ownerUserId === null ? undefined : token,
          );
          await refreshPendingCount();
          if (this.stopOwnerGroup || this.stopRun) break;
          entry = await syncQueueStorage.dequeueNextPending(yaAtendidas, ownerUserId);
        }
      }
      // Pull resolved change requests after the survey loop.
      try {
        const { lastSyncAt } = useSyncStatusStore.getState();
        // Fall back to epoch when lastSyncAt is null (first sync or after app restart)
        // so we always catch any resolved tickets.
        const since = lastSyncAt ?? new Date(0);
        // M2 (auditoría 44): las resueltas son del usuario del token, así que se
        // consultan por dueño con el token de cada uno (y una vez con la sesión
        // activa para los registros sin dueño).
        const pulled = new Set<string>();
        for (const { ownerUserId, token } of plan.toProcess) {
          const key = ownerUserId ?? '__active__';
          if (pulled.has(key)) continue;
          pulled.add(key);
          await this.pullResolvedChangeRequests(
            since,
            ...(ownerUserId === null ? [] : [{ authToken: token }]),
          );
        }
        if (this.hasActiveToken && !pulled.has('__active__') && !pulled.has(activeUserId ?? '')) {
          await this.pullResolvedChangeRequests(since);
        }
      } catch (err) {
        logger.error('[Sync] pullResolvedChangeRequests failed, continuing anyway', err);
      }

      // Spec 103 (DM4) — tras una corrida con envíos, se refresca la foto de
      // cobertura para que lo aplicado figure «aplicado» desde el servidor.
      // Mejor esfuerzo: un fallo conserva la foto anterior y no afecta la sync.
      const pendingAfter = await this.countAllPending();
      if (
        shouldRefreshCoverageAfterRun({ attended: yaAtendidas.length, pendingBefore, pendingAfter }) &&
        !this.stopRun &&
        this.consecutiveNetworkFailures === 0
      ) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { useCachedCampaignsStore } = require('../store/useCachedCampaignsStore') as typeof import('../store/useCachedCampaignsStore');
          await useCachedCampaignsStore.getState().refreshCoverageSnapshot();
        } catch (err) {
          logger.warn(
            `[Sync] no se pudo refrescar la foto de cobertura: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      // isProcessing must clear even if the cleanup below throws, or every
      // future processAll() call silently no-ops forever (see the guard at
      // the top of this method).
      this.isProcessing = false;
      setSyncingId(null);
      markSyncCompleted();

      // Reset any entries left in_flight (e.g., deferred due to unresolved session)
      // so they're retried on the next sync run.
      try {
        await syncQueueStorage.resetInFlightToRetry(
          Array.from(this.interactiveInFlightSurveyIds),
        );
      } catch (err) {
        logger.error('[Sync] resetInFlightToRetry failed', err);
      }
      await refreshPendingCount();
    }
  }

  private async flushPendingChangeRequests(): Promise<void> {
    const pending = await changeRequestStorage.listPendingSync();
    if (pending.length === 0) return;

    // Spec 86 (D6): cada solicitud sale con el token de su dueño — el backend
    // la atribuye (y deduplica por `localId + createdBy`) al usuario del token.
    const skippedOwners = new Set<string>();
    for (const cr of pending) {
      const owner = cr.ownerUserId ?? null;
      if (owner && skippedOwners.has(owner)) continue;

      const token = owner ? await this.tokenFor(owner) : null;
      if (owner && (!token || this.failedTokens.get(owner) === token)) {
        skippedOwners.add(owner);
        continue;
      }
      // Sin dueño: se envía con la sesión activa, que debe tener token.
      if (!owner && !this.hasActiveToken) return;

      try {
        await postChangeRequest(
          { description: cr.description, farmerId: cr.farmerId, localId: cr.id },
          ...(token ? [{ authToken: token }] : []),
        );
      } catch (err) {
        const action = resolveSyncErrorAction(err);
        if (action === 'retry_auth') {
          // Dueño `null`: el 401 es de la sesión activa, que ya avisó por
          // `authEvents`; no hay nada más que enviar con ella.
          if (!owner || !token) return;
          this.failedTokens.set(owner, token);
          skippedOwners.add(owner);
          continue;
        }
        if (action === 'retry_transient') {
          this.stopRun = true;
          return;
        }
        throw err;
      }
      await changeRequestStorage.markSynced(cr.id);
      logger.info(`[Sync] change request ${cr.id} synced`);
    }

    await useChangeRequestStore.getState().loadAll();
  }

  private async pullResolvedChangeRequests(since: Date, ...auth: [RequestOptions] | []): Promise<void> {
    const resolved = await fetchMyResolved(since, ...auth);
    if (resolved.length === 0) return;

    let newCount = 0;
    for (const item of resolved) {
      if (!item.localId) continue;
      await changeRequestStorage.markResolved(item.localId, new Date(item.resolvedAt));
      newCount++;
    }

    if (newCount > 0) {
      useChangeRequestStore.getState().setHasNewResolved(true);
      await useChangeRequestStore.getState().loadAll();
      logger.info(`[Sync] ${newCount} change request(s) marked as resolved`);
    }
  }

  // Spec 81, Fase 3 — `interactive` distingue el camino donde hay un
  // encuestador esperando en pantalla (processSurveyNow()) del ciclo de
  // fondo (processAll()). En el primero, handleNetworkError() no debe
  // dormir el backoff completo (hasta 60s): el "Reintentar" se quedaría
  // colgado sin ninguna señal en pantalla.
  private async processEntry(
    entry: SyncQueueEntry,
    interactive = false,
    knownToken?: string,
  ): Promise<void> {
    // Spec 86 (D6): el ítem sale con el token de su dueño. Sin dueño conocido
    // se usa el de la sesión activa (comportamiento anterior).
    const authToken = knownToken ?? (await this.tokenFor(entry.ownerUserId));
    if (authToken) entry = { ...entry, authToken };

    if (entry.itemType === 'farm-plot') {
      await this.processFarmPlotEntry(entry, interactive);
    } else if (entry.itemType === 'skip-step') {
      await this.processLegacySkipStepEntry(entry);
    } else if (entry.itemType === 'consent') {
      await this.processConsentEntry(entry, interactive);
    } else {
      await this.processSurveyEntry(entry, interactive);
    }
  }

  // Spec 78 — entry.surveyId guarda el id local de `consent_records` (mismo
  // convenio que farm-plot con farmPlotId). Spec 103 (DM9): la constancia se
  // ancla a un productor o a una encuesta. Un 4xx aquí NUNCA debe frenar el
  // resto de la cola: la constancia perdida se reporta para reconciliar desde
  // el panel (ver "Puntos delicados", 2, en spec/78_consentimiento_informado_tratamiento_datos.md).
  private async processConsentEntry(entry: SyncQueueEntry, interactive = false): Promise<void> {
    await syncQueueStorage.markInFlight(entry.id);

    try {
      const draft = await consentRecordStore.get(entry.surveyId);
      if (!draft) {
        await syncQueueStorage.markSynced(entry.id);
        return;
      }

      if (draft.status === 'synced') {
        await syncQueueStorage.markSynced(entry.id);
        return;
      }

      // Spec 104 (etapa C) — una constancia heredada de una sesión de campaña ya no
      // puede anclarse a la sesión (el backend responde 400): se ancla al productor
      // de esa sesión, si el dispositivo lo conoce.
      let anchorInput: { farmerId?: string; surveyId?: string } = {
        farmerId: draft.farmerId,
        surveyId: draft.surveyId,
      };
      if (draft.sessionId && !draft.farmerId && !draft.surveyId) {
        const sessionFarmerId = await this.legacySessionFarmerFor(draft.sessionId);
        if (!sessionFarmerId) {
          logger.warn(`[Sync] legacy consent entry ${entry.id} has no farmer to anchor to`);
          await consentRecordStore.markFailed(draft.id);
          await syncQueueStorage.markFailedValidation(entry.id, LEGACY_CONSENT_WITHOUT_FARMER);
          return;
        }
        // Un productor provisional se traduce al real por documento si la caché ya
        // lo conoce; si no, la constancia espera (sin contar intento) a que la
        // extracción de su Registro lo remapee en las encuestas de la sesión.
        const realFarmerId = isLocalId(sessionFarmerId)
          ? await resolveDraftFarmerId(sessionFarmerId, this.farmerCacheLookup)
          : sessionFarmerId;
        anchorInput = { farmerId: realFarmerId ?? sessionFarmerId };
      }

      const outcome = await resolveConsentAnchorForSync(anchorInput, {
        backendSurveyIdOf: (localId) => surveyDraftStore.getBackendSurveyId(localId),
      });
      if (outcome.kind === 'defer') {
        // Vuelve a pending sin contar intento; no es un fallo.
        await syncQueueStorage.resetInFlightToRetryById(entry.id);
        logger.info(`[Sync] consent entry ${entry.id} deferred: ${outcome.reason}`);
        return;
      }
      const response = await submitConsent(
        buildAnchoredConsentPayload(draft, outcome.anchor),
        ...this.authArgs(entry),
      );
      await consentRecordStore.markSynced(draft.id);
      await syncQueueStorage.markSynced(entry.id);
      logger.info(`[Sync] processed anchored consent entry ${entry.id} → ${response.consentRecordId}`);
      this.consecutiveNetworkFailures = 0;
    } catch (error) {
      if (await this.deferOnAuthOrRateLimit(entry, error)) return;
      if (error instanceof NetworkError) {
        logger.error('[Sync] network error (consent)', error);
        await this.handleNetworkError(entry, interactive);
      } else {
        logger.error('[Sync] validation error (consent)', error);
        captureError(error, { consentRecordId: entry.surveyId, entryId: entry.id });
        const detail = error instanceof Error ? error.message : String(error);
        await consentRecordStore.markFailed(entry.surveyId);
        await syncQueueStorage.markFailedValidation(entry.id, detail);
        this.consecutiveNetworkFailures = 0;
      }
    }
  }

  // Spec 104 (etapa C) — un salto de paso de campaña hecho sin conexión ya no
  // tiene a dónde ir (`skip-step` se retiró). No lleva respuestas, así que no se
  // pierde nada: queda en `failed_validation` con un mensaje explícito en vez de
  // reintentarse para siempre o desaparecer en silencio.
  private async processLegacySkipStepEntry(entry: SyncQueueEntry): Promise<void> {
    logger.warn(`[Sync] legacy skip-step entry ${entry.id} can no longer be sent (campaigns retired)`);
    await syncQueueStorage.markFailedValidation(entry.id, LEGACY_SKIP_STEP_RETIRED);
  }

  private readonly farmerCacheLookup = {
    documentoDe: async (id: string) => (await farmerCacheStorage.get(id))?.documentId ?? null,
    idRealDe: async (doc: string) => (await farmerCacheStorage.getByDocumentId(doc))?.farmerId ?? null,
  };

  // Spec 104 (etapa C) — productor de una sesión de campaña heredada. Un fallo de
  // lectura local no debe tumbar la corrida: se trata como «sin productor».
  private async legacySessionFarmerFor(sessionId: string): Promise<string | null> {
    try {
      return await findLegacySessionFarmerId(sessionId);
    } catch (err) {
      logger.warn(
        `[Sync] could not read the farmer of legacy session ${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private async processSurveyEntry(entry: SyncQueueEntry, interactive = false): Promise<void> {
    await syncQueueStorage.markInFlight(entry.id);

    try {
      // Spec 70, Fase 3 — decidir si hay contenido real ANTES de materializar,
      // usando el borrador (`draft.answers`), no el payload de envío. Antes,
      // materializar pasaba siempre que `isLocalId(entry.surveyId)`, sin mirar
      // si había respuestas — eso es exactamente el vector 2: una fila vacía
      // quedaba creada en el backend para siempre. El payload de envío NO
      // sirve como señal aquí: una encuesta con solo una respuesta multimedia
      // aún sin subir construye un payload vacío a propósito
      // (`buildResponsesPayload` la omite hasta que resuelva `attachmentId`),
      // pero sí tiene contenido real y debe materializarse igual — de lo
      // contrario `MediaUploadService` nunca consigue un `surveyId` real para
      // pedir la URL prefirmada.
      const draft = await surveyDraftStore.loadDraft(entry.surveyId);
      const hasAnswers = !!draft && Object.keys(draft.answers).length > 0;

      if (!hasAnswers) {
        logger.warn(
          `[Sync] entry ${entry.id} has no answers — not materializing survey ${entry.surveyId}`,
        );
        await syncQueueStorage.markSynced(entry.id);
        await surveyDraftStore.markSynced(entry.surveyId);
        return;
      }

      // If the survey was created offline (or deferred — see beginSurvey.ts),
      // it doesn't exist on the backend yet. Create it now that we know
      // there's real content, to obtain a real surveyId — needed unconditionally
      // from here on, including by MediaUploadService for any pending attachment.
      let realSurveyId = entry.surveyId;
      if (isLocalId(entry.surveyId)) {
        realSurveyId =
          (await surveyDraftStore.getBackendSurveyId(entry.surveyId)) ??
          (await this.materializeSurvey(entry));
        // Persisted so a failed media attachment can still be retried after
        // this survey syncs and its local `id` (still the local one) is all
        // that's left to look it up by — see surveyDraftStore.getBackendSurveyId.
        await surveyDraftStore.setBackendSurveyId(entry.surveyId, realSurveyId);
      }

      const payload = await this.buildPayload(entry, realSurveyId);

      if (!payload || payload.length === 0) {
        // Every answer is media still pending upload/confirmation (or
        // otherwise unresolved) — the survey is already materialized (it has
        // real content) but there's nothing to submit yet. The manual retry
        // flow (MediaUploadService.retryEntry) links the response once the
        // upload confirms; see its docs for why that's safe here. Logged
        // explicitly so this doesn't read as a silent "synced with nothing
        // sent" (see the `!hasAnswers` branch above for the case this isn't).
        logger.warn(
          `[Sync] entry ${entry.id} materialized survey ${realSurveyId} but has nothing to submit yet ` +
            '(pending media attachment, most likely) — closing the queue entry locally',
        );
        await syncQueueStorage.markSynced(entry.id);
        await surveyDraftStore.markSynced(entry.surveyId);
        return;
      }

      // Log any response items with suspicious optionId values before sending.
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      for (const item of payload) {
        if (item.optionId !== undefined && !UUID_RE.test(item.optionId)) {
          const msg = `[Sync] NON-UUID optionId detected before submit — questionId: ${item.questionId}, optionId: "${item.optionId}", surveyId: ${realSurveyId}`;
          logger.error(msg);
        }
      }

      await submitResponsesBatch(payload, ...this.authArgs(entry));
      await markSurveyAsSynced(realSurveyId, ...this.authArgs(entry));

      // Spec 96 — el backend extrae dentro del batch; aquí solo se lee el resultado.
      await this.syncExtractionResult(entry, realSurveyId);

      // Non-blocking telemetry — ignore errors
      httpClient.post(
        endpoints.telemetrySync,
        {
          surveyId: realSurveyId,
          attempts: entry.attempts,
        },
        ...this.authArgs(entry),
      ).catch(() => {});

      await syncQueueStorage.markSynced(entry.id);
      await surveyDraftStore.markSynced(entry.surveyId);

      logger.info(`[Sync] processed entry ${entry.id} for survey ${realSurveyId}`);
      this.consecutiveNetworkFailures = 0;
    } catch (error) {
      if (await this.deferOnAuthOrRateLimit(entry, error)) return;
      if (error instanceof NetworkError) {
        logger.error('[Sync] network error', error);
        await this.handleNetworkError(entry, interactive);
      } else {
        logger.error('[Sync] validation error', error);
        captureError(error, { surveyId: entry.surveyId, entryId: entry.id });
        const detail = error instanceof Error ? error.message : String(error);
        await syncQueueStorage.markFailedValidation(entry.id, detail);
        this.consecutiveNetworkFailures = 0;
      }
    }
  }

  // Handles entries with itemType 'farm-plot'; entry.surveyId holds the local farmPlotId (per D5).
  private async processFarmPlotEntry(entry: SyncQueueEntry, interactive = false): Promise<void> {
    await syncQueueStorage.markInFlight(entry.id);

    try {
      const draft = await farmPlotStore.loadDraft(entry.surveyId);

      if (!draft) {
        await syncQueueStorage.markSynced(entry.id);
        return;
      }

      // Guarda de idempotencia: si el lote ya se marcó `synced` (ej. un
      // intento anterior creó el lote en el backend pero la entrada de la
      // cola no llegó a marcarse sincronizada antes de un cierre de la app,
      // y quedó para reintentar), no volver a crearlo — createFarmPlot() no
      // es idempotente y duplicaría el lote en el backend.
      if (draft.status === 'synced') {
        await syncQueueStorage.markSynced(entry.id);
        logger.info(`[Sync] farm-plot entry ${entry.id} already synced locally, skipping re-create`);
        return;
      }

      const { farmPlotId } = await createFarmPlot(
        {
          farmId: draft.farmId,
          name: draft.name,
          description: draft.description,
          area: draft.area,
          capturedOffline: draft.capturedOffline,
          polygon: draft.polygon,
        },
        ...this.authArgs(entry),
      );

      await farmPlotStore.markSynced(draft.id);
      await syncQueueStorage.markSynced(entry.id);

      logger.info(`[Sync] processed farm-plot entry ${entry.id} for plot ${farmPlotId}`);
      this.consecutiveNetworkFailures = 0;
    } catch (error) {
      if (await this.deferOnAuthOrRateLimit(entry, error)) return;
      if (error instanceof NetworkError) {
        logger.error('[Sync] network error (farm-plot)', error);
        await this.handleNetworkError(entry, interactive);
      } else {
        logger.error('[Sync] validation error (farm-plot)', error);
        captureError(error, { farmPlotId: entry.surveyId, entryId: entry.id });
        const detail = error instanceof Error ? error.message : String(error);
        await syncQueueStorage.markFailedValidation(entry.id, detail);
        this.consecutiveNetworkFailures = 0;
      }
    }
  }

  // Creates the survey on the backend for surveys that were started offline.
  // Returns the real surveyId assigned by the backend.
  private async materializeSurvey(entry: SyncQueueEntry): Promise<string> {
    const draft = await surveyDraftStore.loadDraft(entry.surveyId);
    if (!draft) throw new Error(`Draft not found for local survey ${entry.surveyId}`);

    // `farmerId` viaja desde el borrador: al unificar la creación en este
    // único camino (Fase 2) se perdió el vínculo que el camino online de
    // `start.tsx` sí enviaba, y toda encuesta nueva quedaba con
    // `survey.farmer = NULL`. Las consultas caían a `campaignSession.farmer`,
    // así que no se notaba, pero el dato se perdía igual.
    //
    // Spec 70, Fase 9 — `clientSurveyId: entry.surveyId` es el id local
    // (`local_survey_<uuid>`) que sobrevive al reintento. Si este POST llega
    // al backend y crea la fila, pero la respuesta se pierde (reconexión
    // inestable — el escenario real de `TC-070-04`), el siguiente intento
    // reenvía el mismo id local y el backend devuelve la encuesta ya creada
    // en vez de duplicarla. Sin esto, cada reintento generaba una fila nueva.
    // Spec 90 — el `farmerId` del borrador puede ser provisional
    // (`local_farmer_…`) si esta encuesta no es de registro y por tanto nunca
    // pasó por `extractFarmer`. Enviarlo tal cual lo rechaza el backend con un
    // 400 (`@IsUUID`) y condena la encuesta entera. Se resuelve al id real por
    // documento, y si no hay forma se omite el campo.
    // Spec 96 (D-96-10) — con un productor provisional se envía además
    // `clientFarmerId`: el backend lo ancla al real al extraer. Un productor
    // real nunca lo lleva.
    const clientFarmerId = draft.farmerId && isLocalId(draft.farmerId) ? draft.farmerId : null;

    // Spec 96 (test-096 TC-07) — en un Registro/S1/S2 con productor provisional
    // la identidad la resuelve el backend al extraer (por documento, con
    // colisión incluida). Resolver aquí el id provisional por documento enviaba
    // el real de otra persona con el mismo documento, y el backend, al ver la
    // encuesta ya anclada, saltaba la detección de colisión.
    const instrument = clientFarmerId ? await instrumentCacheStorage.get(draft.instrumentId) : null;
    if (clientFarmerId && !instrument) {
      // Sin el instrumento en caché no se sabe si es de registro: se cae a resolver por documento.
      logger.warn(`[Sync] instrument not in cache for survey ${entry.surveyId}, resolving farmerId by document`);
    }
    const flowCode = instrument ? resolveRegistrationFlowCode(instrument.code) : null;
    const backendResuelveIdentidad = flowCode === 'REG' || flowCode === 'S1' || flowCode === 'S2';

    // Spec 104 (etapa C) — un borrador de campaña heredado sin productor propio
    // se ancla al productor de su sesión (el backend ya no lo hereda de ella).
    const legacySessionId = draft.campaignSessionId ?? entry.campaignSessionId;
    const draftFarmerId =
      draft.farmerId ??
      (legacySessionId && !backendResuelveIdentidad
        ? ((await this.legacySessionFarmerFor(legacySessionId)) ?? undefined)
        : undefined);

    const farmerIdParaBackend = backendResuelveIdentidad
      ? undefined
      : await resolveDraftFarmerId(draftFarmerId, this.farmerCacheLookup);

    // Spec 103 — anclas de finca y cultivo del flujo por productor. Un contexto
    // incompleto (cultivo sin finca) no se envía: queda en failed_validation.
    if (!isAnchorComplete(draft)) {
      throw new Error(`Contexto de encuesta incompleto (cultivo sin finca) — survey ${entry.surveyId}`);
    }

    const { surveyId: realSurveyId } = await createSurvey(
      {
        instrumentIds: [draft.instrumentId],
        // Spec 104 (etapa C) — nunca `campaignSessionId` ni `stepOrder` (400).
        ...(draft.farmId ? { farmId: draft.farmId } : {}),
        ...(draft.farmCropId ? { farmCropId: draft.farmCropId } : {}),
        clientSurveyId: entry.surveyId,
        ...(farmerIdParaBackend ? { farmerId: farmerIdParaBackend } : {}),
        ...(clientFarmerId ? { clientFarmerId } : {}),
      },
      ...this.authArgs(entry),
    );

    logger.info(`[Sync] materialized local survey ${entry.surveyId} → ${realSurveyId}`);
    return realSurveyId;
  }

  // Spec 96 — lee el resultado de la extracción que el backend hizo dentro del
  // batch (spec 95) para los borradores de Registro / S1 / S2. Un fallo aquí no
  // condena la entrada (D-96-6): las respuestas ya están en el backend y el
  // replay del backend cubre la extracción; solo un error de red se propaga para
  // que la entrada vuelva a `pending` (el batch es idempotente).
  private async syncExtractionResult(entry: SyncQueueEntry, realSurveyId: string): Promise<void> {
    try {
      const draft = await surveyDraftStore.loadDraft(entry.surveyId);
      if (!draft) return;

      const instrument = await instrumentCacheStorage.get(draft.instrumentId);
      if (!instrument) {
        logger.warn(`[Sync] instrument not in cache for survey ${entry.surveyId}, skipping extraction`);
        return;
      }

      // Spec 84 — `REG` reemplaza a S1+S2; `S1`/`S2` siguen por borradores viejos.
      const code = resolveRegistrationFlowCode(instrument.code);
      if (code !== 'REG' && code !== 'S1' && code !== 'S2') return;

      let outcome: ReturnType<typeof interpretExtraction> = interpretExtraction(
        await getSurveyExtraction(realSurveyId, ...this.authArgs(entry)),
      );

      if (outcome.kind === 'retry_alias') {
        // D-96-1 (c) — un único reintento por el alias (extracción en error o sin
        // estado). Si el alias devuelve 409, la colisión se trata igual que si la
        // vista la hubiera informado.
        try {
          const result = await extractFarmer(realSurveyId, undefined, ...this.authArgs(entry));
          await this.applyAliasResult(entry, result);
          return;
        } catch (err) {
          if (!(err instanceof DocumentIdCollisionError)) throw err;
          outcome = {
            kind: 'collision',
            documentId: err.documentId,
            submittedName: err.submittedName,
            existingFarmerName: err.existingFarmerName,
          };
        }
      }

      if (outcome.kind === 'collision') {
        // Spec 68, Fase 5 / D-H3-1 — sin nadie frente al agricultor, el default es
        // «registrar aparte»: la única opción reversible por un administrador.
        logger.warn(
          `[Sync] documentId collision for survey ${realSurveyId} (document ${outcome.documentId}: ` +
            `submitted "${outcome.submittedName}" vs existing "${outcome.existingFarmerName}") — ` +
            'resolving as separate_person, pending admin review',
        );
        const result = await extractFarmer(
          realSurveyId,
          { resolution: 'separate_person' },
          ...this.authArgs(entry),
        );
        await this.applyAliasResult(entry, result);
        return;
      }

      if (outcome.kind === 'blocked') {
        logger.warn(`[Sync] extraction for survey ${realSurveyId} has no farmer yet — left to the backend`);
        return;
      }

      await this.applyResolvedExtraction(entry, outcome);
    } catch (error) {
      // Red, 401 y 429 siguen su camino normal (la entrada vuelve a `pending`).
      if (error instanceof NetworkError) throw error;
      const action = resolveSyncErrorAction(error);
      if (action === 'retry_auth' || action === 'retry_transient') throw error;
      logger.error(`[Sync] extraction read failed for survey ${realSurveyId}`, error);
      captureError(error, { surveyId: entry.surveyId, entryId: entry.id, step: 'extraction' });
    }
  }

  private async applyAliasResult(
    entry: SyncQueueEntry,
    result: Awaited<ReturnType<typeof extractFarmer>>,
  ): Promise<void> {
    const farm = result.farmer.farm;
    await this.applyResolvedExtraction(entry, {
      farmerId: result.farmer.farmerId,
      farmerName: result.farmer.name,
      farmId: result.extraction?.farmId ?? farm?.farmId ?? null,
      farmName: farm?.name ?? null,
      clientFarmerId: null,
      crops: result.crops ?? farm?.crops ?? [],
      documentId: result.farmer.documentId,
      phone: result.farmer.phone,
    });
  }

  // Guarda cultivos de la sesión, remapea el id provisional por alias (D: sin
  // `listRecent` ni búsqueda por documento) y cachea la identidad real.
  private async applyResolvedExtraction(
    entry: SyncQueueEntry,
    r: {
      farmerId: string;
      farmerName: string;
      farmId: string | null;
      farmName: string | null;
      clientFarmerId: string | null;
      crops: FarmerIdentity['crops'];
      documentId?: string | null;
      phone?: string | null;
    },
  ): Promise<void> {
    // Fila provisional: el alias del backend, o el id que viajó en el borrador.
    const draft = await surveyDraftStore.loadDraft(entry.surveyId);
    const localFarmerId =
      r.clientFarmerId && isLocalId(r.clientFarmerId)
        ? r.clientFarmerId
        : draft?.farmerId && isLocalId(draft.farmerId)
          ? draft.farmerId
          : null;
    const provisional = localFarmerId ? await farmerCacheStorage.get(localFarmerId) : null;
    // Sin fila provisional, la vista no trae documento ni teléfono: se conservan los
    // de la fila real existente para no pisarlos con NULL (D-96-4).
    const existingReal = provisional ? null : await farmerCacheStorage.get(r.farmerId);

    if (localFarmerId) {
      await db.update(surveys).set({ farmerId: r.farmerId }).where(eq(surveys.farmerId, localFarmerId));
      // Spec 103 — constancias y foto de cobertura siguen al productor real.
      try {
        await consentRecordStore.remapFarmer(localFarmerId, r.farmerId);
        await coverageCacheStorage.remapFarmer(localFarmerId, r.farmerId);
      } catch (err) {
        logger.warn(
          `[Sync] failed to remap provisional farmer ${localFarmerId} in consents/coverage: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      try {
        await farmerCacheStorage.remove(localFarmerId);
      } catch (err) {
        logger.warn(
          `[Sync] failed to remove provisional farmer cache entry ${localFarmerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // D-96-4 — la vista no trae documento ni teléfono: salen de la fila provisional.
    await cacheFarmerIdentity({
      farmerId: r.farmerId,
      name: r.farmerName || existingReal?.name || provisional?.name || '',
      documentId: r.documentId ?? provisional?.documentId ?? existingReal?.documentId,
      phone: r.phone ?? provisional?.phone ?? existingReal?.phone,
      farmName: r.farmName ?? existingReal?.farmName ?? undefined,
      farmId: r.farmId ?? undefined,
      crops: r.crops,
    });

    // Hallazgo TC-078-013 (spec 78): llevar el consentimiento de la fila provisional.
    if (provisional?.consentVersion && provisional.consentedAt) {
      try {
        await farmerCacheStorage.recordConsent(r.farmerId, provisional.consentVersion, provisional.consentedAt);
      } catch (err) {
        logger.warn(
          `[Sync] failed to carry over cached consent to ${r.farmerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    logger.info(`[Sync] extraction applied for survey ${entry.surveyId}`);
  }

  private async buildPayload(entry: SyncQueueEntry, realSurveyId: string) {
    const draft = await surveyDraftStore.loadDraft(entry.surveyId);
    if (!draft) return [];

    const instrument = await instrumentCacheStorage.get(draft.instrumentId);
    if (!instrument) return [];

    const attachmentIds = await MediaUploadService.processPendingForSurvey(
      entry.surveyId,
      realSurveyId,
      ...this.authArgs(entry),
    );

    const flattenedQuestions = flattenSections(instrument.sections);

    // Spec 87 (D7): `buildResponsesPayload` omite las respuestas número + unidad a
    // medias para no tumbar el lote. Se registra antes el valor que se descarta,
    // para que pueda reingresarse a mano.
    const discarded = findIncompleteNumericUnitAnswers(flattenedQuestions, draft.answers);
    if (discarded.length > 0) {
      logger.warn(
        `[Sync] survey ${entry.surveyId}: ${discarded.length} incomplete numeric_with_unit answer(s) sent without value`,
      );
      await discardedAnswersStorage.record(entry.surveyId, realSurveyId, discarded);
    }

    // Spec 86 — el texto de "Otros" viaja en la propia respuesta (textValue de la
    // fila isOther); la app ya no crea opciones en el instrumento al sincronizar.
    // El borrador local conserva `optionId` de "Otros" y `otherText`, así que el
    // detalle de «Realizadas» (spec 92) lo muestra sin pasos extra.
    return buildResponsesPayload(realSurveyId, flattenedQuestions, draft.answers, attachmentIds);
  }

  private async handleNetworkError(entry: SyncQueueEntry, interactive = false): Promise<void> {
    this.consecutiveNetworkFailures++;
    await syncQueueStorage.incrementAttempts(entry.id);

    const delayMs = Math.min(
      BACKOFF_BASE_MS * Math.pow(2, entry.attempts),
      BACKOFF_MAX_MS
    );

    // Spec 81, Fase 3 — en el camino interactivo (processSurveyNow()) no
    // dormimos el backoff completo: con `attempts` alto llegaba a esperar
    // hasta 60s con el encuestador mirando la pantalla, sin ninguna señal de
    // que la app seguía trabajando. El backoff de fondo (processAll()) sigue
    // igual: ahí sí importa espaciar los reintentos entre corridas.
    if (!interactive && this.consecutiveNetworkFailures < MAX_CONSECUTIVE_NETWORK_FAILURES) {
      await sleep(delayMs);
    }
  }

  async processSurveyNow(surveyId: string): Promise<void> {
    // Spec 91 — corrección de auditoría (docs/reports/auditorias/45-…): si
    // esta misma encuesta ya tiene otra llamada interactiva en vuelo en esta
    // sesión (p. ej. una reentrada al orquestador mientras la primera
    // todavía no termina), no competir por la entrada — solo esperarla,
    // igual que se espera a un `processAll()` de fondo.
    if (this.interactiveInFlightSurveyIds.has(surveyId)) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const active = await syncQueueStorage.getActiveBySurveyId(surveyId);
        if (!active) return;
        await sleep(300);
      }
      return;
    }

    this.interactiveInFlightSurveyIds.add(surveyId);
    try {
      // Spec 91 — reclamación atómica: leer y marcar `in_flight` en una
      // transición `UPDATE … WHERE status = 'pending'` re-verificada, en vez
      // del `getPendingBySurveyId()` + `processEntry()` de antes. Ese camino
      // anterior tenía una ventana entre leer y procesar donde un
      // `processAll()` de fondo (disparado por `enqueueSubmission()` justo
      // antes de este método) podía tomar la misma entrada primero — con
      // esta reclamación, solo uno de los dos se la queda; el otro cae al
      // bucle de espera de abajo, sin reenviar nada.
      let entry = await syncQueueStorage.claimPendingBySurveyId(surveyId);

      // Spec 81, Fase 3 — un intento anterior (este mismo camino
      // interactivo, o un `processAll()` interrumpido) puede haber dejado la
      // entrada en `in_flight` sin que nadie la esté procesando de verdad
      // ahora mismo. Spec 91 — resetear solo si no hay un `processAll()`
      // vivo en esta sesión (`isProcessing`): si lo hay, cualquier
      // `in_flight` le pertenece a esa corrida, no está abandonado.
      if (!entry && !this.isProcessing) {
        await syncQueueStorage.resetInFlightToRetryBySurveyId(surveyId);
        entry = await syncQueueStorage.claimPendingBySurveyId(surveyId);
      }

      if (entry) {
        await this.processEntry(entry, true);
        return;
      }

      // La entrada ya está en manos de otra corrida (processAll() en vuelo,
      // u otra llamada interactiva), o ya se sincronizó. Esperar hasta 10s.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const active = await syncQueueStorage.getActiveBySurveyId(surveyId);
        if (!active) return;
        await sleep(300);
      }
    } finally {
      this.interactiveInFlightSurveyIds.delete(surveyId);
    }
  }

  resetNetworkFailures(): void {
    this.consecutiveNetworkFailures = 0;
    // Spec 86: al reconectar se vuelve a intentar a los dueños que recibieron un
    // 401; si su token sigue vencido, cuesta un solo request y vuelven a esperar.
    this.failedTokens.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const SyncQueueService = new SyncQueueServiceClass();
