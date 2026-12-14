/**
 * Unit tests for SyncQueueService.
 *
 * All external collaborators are mocked so no DB or network is needed.
 */

// ─── Mock declarations (hoisted before imports) ───────────────────────────────

// Spec 86 — la sync procesa por dueño con el token guardado de cada uno: estas
// suites simulan una sesión activa con token para que `processAll()` corra.
jest.mock('../storage/secureStorage', () => ({
  secureStorage: {
    getActiveUserId: jest.fn().mockResolvedValue('user-1'),
    getTokenFor: jest.fn().mockResolvedValue('token-1'),
  },
}));

jest.mock('../storage/syncQueue', () => ({
  syncQueueStorage: {
    dequeueNextPending: jest.fn(),
    // Spec 86 — sin dueño (registros anteriores): se procesan con la sesión activa.
    listPendingOwners: jest.fn().mockResolvedValue([null]),
    markInFlight: jest.fn(),
    markSynced: jest.fn(),
    markFailedValidation: jest.fn(),
    incrementAttempts: jest.fn(),
    getPendingBySurveyId: jest.fn(),
    getActiveBySurveyId: jest.fn(),
    resetInFlightToRetry: jest.fn(),
    resetInFlightToRetryById: jest.fn(),
    resetInFlightToRetryBySurveyId: jest.fn(),
    claimPendingBySurveyId: jest.fn(),
  },
}));

jest.mock('../storage/surveyDraftStore', () => ({
  surveyDraftStore: {
    loadDraft: jest.fn(),
    markSynced: jest.fn(),
    // Spec 104 (etapa C) — materializar una encuesta local heredada.
    getBackendSurveyId: jest.fn().mockResolvedValue(null),
    setBackendSurveyId: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../storage/farmPlotStore', () => ({
  farmPlotStore: {
    loadDraft: jest.fn(),
    markSynced: jest.fn(),
  },
}));

// Spec 86 (M5, auditoría 44): el caso de 401 en consentimientos necesita su
// propio par de mocks; ningún caso anterior ejercía este camino.
jest.mock('../storage/consentRecordStore', () => ({
  consentRecordStore: {
    get: jest.fn(),
    markFailed: jest.fn(),
    markSynced: jest.fn(),
    remapSession: jest.fn(),
  },
}));

jest.mock('../api/consents', () => ({
  submitConsent: jest.fn(),
}));

jest.mock('../api/farmPlots', () => ({
  createFarmPlot: jest.fn(),
}));

jest.mock('../storage/instrumentCache', () => ({
  instrumentCacheStorage: {
    get: jest.fn(),
  },
}));

jest.mock('../api/responses', () => ({
  submitResponsesBatch: jest.fn(),
}));

jest.mock('../api/surveys', () => ({
  markSurveyAsSynced: jest.fn(),
  createSurvey: jest.fn(),
  getSurveyExtraction: jest.fn(),
}));


jest.mock('../api/farmers', () => {
  // DocumentIdCollisionError se toma de la implementación real (spec 68):
  // SyncQueueService la usa con `instanceof`, así que un mock plano de la
  // clase rompería ese chequeo en runtime.
  const actual = jest.requireActual('../api/farmers');
  return {
    extractFarmer: jest.fn(),
    extractCrops: jest.fn(),
    DocumentIdCollisionError: actual.DocumentIdCollisionError,
  };
});


jest.mock('../storage/db/db', () => ({
  db: {
    update: jest.fn(() => ({
      set: jest.fn(() => ({ where: jest.fn().mockResolvedValue(undefined) })),
    })),
  },
}));

jest.mock('../store/useSyncStatusStore', () => ({
  useSyncStatusStore: {
    getState: jest.fn(),
  },
}));

jest.mock('../lib/flattenSections', () => ({
  flattenSections: jest.fn(),
}));

jest.mock('../lib/buildResponsesPayload', () => ({
  buildResponsesPayload: jest.fn(),
}));

jest.mock('../storage/pendingSessions', () => ({
  pendingSessionStorage: {
    listPending: jest.fn().mockResolvedValue([]),
    resolve: jest.fn(),
    markFailed: jest.fn(),
  },
}));

jest.mock('../storage/farmerCache', () => ({
  farmerCacheStorage: {
    listRecent: jest.fn().mockResolvedValue([]),
    upsert: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(null),
    recordConsent: jest.fn().mockResolvedValue(1),
  },
}));

jest.mock('../lib/cacheFarmerIdentity', () => ({
  cacheFarmerIdentity: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../storage/changeRequestStorage', () => ({
  changeRequestStorage: {
    listPendingSync: jest.fn().mockResolvedValue([]),
    markSynced: jest.fn().mockResolvedValue(undefined),
    markResolved: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../api/changeRequests', () => ({
  postChangeRequest: jest.fn().mockResolvedValue(undefined),
  fetchMyResolved: jest.fn().mockResolvedValue([]),
}));

jest.mock('../store/useChangeRequestStore', () => ({
  useChangeRequestStore: {
    getState: jest.fn().mockReturnValue({
      loadAll: jest.fn().mockResolvedValue(undefined),
      setHasNewResolved: jest.fn(),
    }),
  },
}));

// Spec 88 — `processAll()` no procesa la cola sin sesión iniciada (criterio 8).
// Estas suites ejercitan el sync directamente, así que necesitan un token
// simulado. Mock agregado con autorización explícita del usuario (2026-09-21);
// ninguna aserción de estas suites cambió.
jest.mock('../store/useAuthStore', () => ({
  useAuthStore: {
    getState: jest.fn().mockReturnValue({ token: 'test-token' }),
  },
}));


jest.mock('../lib/sentry', () => ({
  captureError: jest.fn(),
}));

// Mocked as a whole (not just its storage collaborators) so SyncQueueService
// tests stay isolated from MediaUploadService's own dependency graph
// (mediaUploadQueueStorage, FileSystem, R2 presigned uploads).
jest.mock('../sync/MediaUploadService', () => ({
  MediaUploadService: {
    processPendingForSurvey: jest.fn().mockResolvedValue({}),
  },
}));

// Spec 104 (etapa C) — la telemetría sale por httpClient.post: se espía para
// verificar que ninguna llamada va a las rutas retiradas de campañas.
jest.mock('../api/httpClient', () => {
  const actual = jest.requireActual('../api/httpClient');
  return { ...actual, httpClient: { post: jest.fn().mockResolvedValue(undefined) } };
});

// ─── Import SUT and mocked modules ───────────────────────────────────────────

import { NetworkError, ServerError, AuthRequiredError, httpClient } from '../api/httpClient';
import { SyncQueueService } from '../sync/SyncQueueService';
import { syncQueueStorage } from '../storage/syncQueue';
import { surveyDraftStore } from '../storage/surveyDraftStore';
import { instrumentCacheStorage } from '../storage/instrumentCache';
import { submitResponsesBatch } from '../api/responses';
import { createSurvey, getSurveyExtraction, markSurveyAsSynced } from '../api/surveys';
import { LEGACY_SKIP_STEP_RETIRED } from '../sync/legacyCampaignIngest';
import { extractFarmer, extractCrops, DocumentIdCollisionError } from '../api/farmers';
import { pendingSessionStorage } from '../storage/pendingSessions';
import { useSyncStatusStore } from '../store/useSyncStatusStore';
import { flattenSections } from '../lib/flattenSections';
import { buildResponsesPayload } from '../lib/buildResponsesPayload';
import { farmerCacheStorage } from '../storage/farmerCache';
import { cacheFarmerIdentity } from '../lib/cacheFarmerIdentity';
import { farmPlotStore } from '../storage/farmPlotStore';
import { secureStorage } from '../storage/secureStorage';
import { createFarmPlot } from '../api/farmPlots';
import { consentRecordStore } from '../storage/consentRecordStore';
import { submitConsent } from '../api/consents';

// ─── Typed mock aliases ───────────────────────────────────────────────────────

const mockDequeueNextPending = syncQueueStorage.dequeueNextPending as jest.Mock;
const mockMarkInFlight = syncQueueStorage.markInFlight as jest.Mock;
const mockMarkSynced = syncQueueStorage.markSynced as jest.Mock;
const mockMarkFailedValidation = syncQueueStorage.markFailedValidation as jest.Mock;
const mockIncrementAttempts = syncQueueStorage.incrementAttempts as jest.Mock;
const mockGetActiveBySurveyId = syncQueueStorage.getActiveBySurveyId as jest.Mock;
const mockResetInFlightToRetryBySurveyId = syncQueueStorage.resetInFlightToRetryBySurveyId as jest.Mock;
const mockClaimPendingBySurveyId = syncQueueStorage.claimPendingBySurveyId as jest.Mock;

const mockLoadDraft = surveyDraftStore.loadDraft as jest.Mock;
const mockMarkSyncedDraft = surveyDraftStore.markSynced as jest.Mock;

const mockInstrumentCacheGet = instrumentCacheStorage.get as jest.Mock;

const mockSubmitResponsesBatch = submitResponsesBatch as jest.Mock;
const mockMarkSurveyAsSynced = markSurveyAsSynced as jest.Mock;
const mockExtractFarmer = extractFarmer as jest.Mock;
const mockExtractCrops = extractCrops as jest.Mock;
const mockFarmerCacheListRecent = farmerCacheStorage.listRecent as jest.Mock;
const mockFarmerCacheRemove = farmerCacheStorage.remove as jest.Mock;
const mockFarmerCacheGet = farmerCacheStorage.get as jest.Mock;
const mockGetExtraction = getSurveyExtraction as unknown as jest.Mock;
const mockCacheFarmerIdentity = cacheFarmerIdentity as jest.Mock;
const mockHttpPost = httpClient.post as jest.Mock;
const mockCreateSurvey = createSurvey as jest.Mock;

const mockFlattenSections = flattenSections as jest.Mock;
const mockBuildResponsesPayload = buildResponsesPayload as jest.Mock;

const mockFarmPlotLoadDraft = farmPlotStore.loadDraft as jest.Mock;
const mockFarmPlotMarkSynced = farmPlotStore.markSynced as jest.Mock;
const mockCreateFarmPlot = createFarmPlot as jest.Mock;

let mockSetSyncingId: jest.Mock;
let mockMarkSyncCompleted: jest.Mock;
let mockRefreshPendingCount: jest.Mock;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'entry-1',
    surveyId: 'survey-1',
    campaignSessionId: 'session-1',
    attempts: 0,
    status: 'pending' as const,
    createdAt: new Date(),
    ...overrides,
  };
}

function makeDraft(instrumentId = 'inst-1') {
  return {
    surveyId: 'survey-1',
    instrumentId,
    answers: { q1: { questionId: 'q1', textValue: 'answer' } },
    updatedAt: new Date(),
  };
}

// Spec 96 — forma de `GET /surveys/:id/extraction` (spec 95).
function extractionView(overrides: Record<string, unknown> = {}) {
  return {
    status: 'done',
    farmerId: 'real-farmer-1',
    farmerName: 'Mateo Quintero',
    existed: false,
    clientFarmerId: null,
    farm: { farmId: 'farm-1', name: 'Finca La Esperanza' },
    farmCropId: null,
    crops: [] as { cropId: string; name: string }[],
    openDiscrepancies: 0,
    extractedAt: '2026-10-28T12:00:00.000Z',
    ...overrides,
  };
}

function makeFarmPlotDraft(overrides: Record<string, unknown> = {}) {
  return {
    id: 'plot-1',
    farmId: 'farm-1',
    name: 'Lote norte',
    description: undefined,
    area: undefined,
    polygon: { points: [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }] },
    status: 'draft' as const,
    capturedOffline: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeInstrument(overrides: Record<string, unknown> = {}) {
  return {
    instrumentId: 'inst-1',
    sections: [{ sectionId: 's1', name: 'Section 1', order: 1, questions: [] }],
    ...overrides,
  };
}

// ─── Test isolation ───────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  SyncQueueService.resetNetworkFailures();

  mockSetSyncingId = jest.fn();
  mockMarkSyncCompleted = jest.fn();
  mockRefreshPendingCount = jest.fn();

  (useSyncStatusStore.getState as jest.Mock).mockReturnValue({
    setSyncingId: mockSetSyncingId,
    markSyncCompleted: mockMarkSyncCompleted,
    refreshPendingCount: mockRefreshPendingCount,
  });

  // Default: no pending entries
  mockDequeueNextPending.mockResolvedValue(null);
  mockRefreshPendingCount.mockResolvedValue(undefined);
  mockMarkInFlight.mockResolvedValue(undefined);
  mockMarkSynced.mockResolvedValue(undefined);
  mockMarkSyncedDraft.mockResolvedValue(undefined);
  mockMarkSurveyAsSynced.mockResolvedValue(undefined);
  mockSubmitResponsesBatch.mockResolvedValue(undefined);
  mockIncrementAttempts.mockResolvedValue(undefined);
  mockMarkFailedValidation.mockResolvedValue(undefined);
  mockLoadDraft.mockResolvedValue(null);
  mockInstrumentCacheGet.mockResolvedValue(null);
  mockFlattenSections.mockReturnValue([]);
  mockBuildResponsesPayload.mockReturnValue([]);
  mockExtractCrops.mockResolvedValue({ crops: [] });
  mockHttpPost.mockResolvedValue(undefined);
  mockCreateSurvey.mockResolvedValue({ surveyId: 'real-survey-1' });
  mockExtractFarmer.mockResolvedValue({
    farmer: { farmerId: 'real-farmer-1', name: 'Mateo Quintero', documentId: '9105558899' },
    existed: false,
  });
  mockFarmerCacheListRecent.mockResolvedValue([]);
  mockFarmerCacheRemove.mockResolvedValue(undefined);
  mockFarmerCacheGet.mockResolvedValue(null);
  // Spec 96 — extracción hecha por el backend dentro del batch.
  mockGetExtraction.mockResolvedValue(extractionView());
  mockCacheFarmerIdentity.mockResolvedValue(undefined);
  mockFarmPlotLoadDraft.mockResolvedValue(null);
  mockFarmPlotMarkSynced.mockResolvedValue(undefined);
  mockCreateFarmPlot.mockResolvedValue({ farmPlotId: 'backend-plot-1' });
});

// ─── processAll: guard conditions ────────────────────────────────────────────

describe('processAll', () => {
  it('does nothing if no pending entries exist', async () => {
    mockDequeueNextPending.mockResolvedValue(null);

    await SyncQueueService.processAll();

    expect(mockDequeueNextPending).toHaveBeenCalledTimes(1);
    expect(mockSubmitResponsesBatch).not.toHaveBeenCalled();
  });

  it('skips processing when consecutiveNetworkFailures >= 5', async () => {
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockFlattenSections.mockReturnValue([{ question: { questionId: 'q1' } }]);
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new NetworkError());

    for (let i = 0; i < 5; i++) {
      mockDequeueNextPending.mockResolvedValueOnce(makeEntry({ id: `entry-${i}` }));
      await SyncQueueService.processAll();
    }

    // Threshold reached; next call should bail out immediately
    const callsBefore = mockDequeueNextPending.mock.calls.length;
    await SyncQueueService.processAll();
    expect(mockDequeueNextPending.mock.calls.length).toBe(callsBefore);
  });

  it('processes entries sequentially until none remain', async () => {
    const e1 = makeEntry({ id: 'e1' });
    const e2 = makeEntry({ id: 'e2', surveyId: 'survey-2' });

    mockDequeueNextPending
      .mockResolvedValueOnce(e1)
      .mockResolvedValueOnce(e2)
      .mockResolvedValue(null);

    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());

    await SyncQueueService.processAll();

    expect(mockMarkSynced).toHaveBeenCalledWith('e1');
    expect(mockMarkSynced).toHaveBeenCalledWith('e2');
  });

  it('calls setSyncingId and markSyncCompleted around the loop', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());

    await SyncQueueService.processAll();

    expect(mockSetSyncingId).toHaveBeenCalledWith(entry.id);
    expect(mockSetSyncingId).toHaveBeenCalledWith(null);
    expect(mockMarkSyncCompleted).toHaveBeenCalledTimes(1);
  });
});

// ─── processSurveyNow: no debe duplicar el envío de un processAll() en vuelo ──
// Spec 91 — encontrado en la ronda manual de test-091 (TC-091-006): con red
// lenta, el `processAll()` de fondo que dispara `enqueueSubmission()` y el
// `processSurveyNow()` del orquestador podían competir por la misma entrada,
// produciendo dos POST /api/surveys para el mismo borrador.

describe('processSurveyNow — no compite con un processAll() en vuelo', () => {
  it('no resetea ni reprocesa la entrada mientras processAll() sigue corriendo', async () => {
    // `dequeueNextPending` no resuelve todavía: simula que processAll() sigue
    // en vuelo (isProcessing = true, que se fija de forma síncrona antes de
    // este await) esperando su primer paso.
    let releaseDequeue: (value: unknown) => void = () => {};
    const hangingDequeue = new Promise((resolve) => {
      releaseDequeue = resolve;
    });
    mockDequeueNextPending.mockReturnValueOnce(hangingDequeue);

    const processAllPromise = SyncQueueService.processAll();

    // Deja correr el event loop lo justo para que processAll() llegue a su
    // primer `await dequeueNextPending(...)` y fije isProcessing = true.
    await Promise.resolve();

    // Mientras tanto, el orquestador pide procesar la misma encuesta. La
    // entrada ya no está `pending` (processAll() la tomó primero con su
    // propio dequeue), así que la reclamación atómica no encuentra nada.
    mockClaimPendingBySurveyId.mockResolvedValue(null);
    mockGetActiveBySurveyId.mockResolvedValue(null); // resuelve el bucle de espera de inmediato
    await SyncQueueService.processSurveyNow('survey-1');

    // No debe haber reseteado nada: eso es lo que antes producía el segundo
    // POST. `isProcessing` sigue true (processAll() no terminó), así que el
    // reseteo condicional tampoco corre.
    expect(mockResetInFlightToRetryBySurveyId).not.toHaveBeenCalled();
    expect(mockGetActiveBySurveyId).toHaveBeenCalledWith('survey-1');

    // Cerrar processAll() para no dejar una promesa colgada.
    releaseDequeue(null);
    await processAllPromise;
  });

  it('reclama y procesa una entrada genuinamente pendiente, sin resetear nada', async () => {
    const entry = makeEntry();
    mockClaimPendingBySurveyId.mockResolvedValue(entry);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());

    await SyncQueueService.processSurveyNow('survey-1');

    // La entrada estaba genuinamente `pending`: la reclamación atómica la
    // toma directo, sin necesidad de resetear ningún `in_flight` abandonado.
    expect(mockResetInFlightToRetryBySurveyId).not.toHaveBeenCalled();
    expect(mockClaimPendingBySurveyId).toHaveBeenCalledWith('survey-1');
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });

  it('resetea y reclama cuando la entrada quedó in_flight abandonada (sin processAll en vuelo)', async () => {
    const entry = makeEntry();
    // Primera reclamación: nada pending (la entrada sigue in_flight de una
    // corrida anterior interrumpida). Sin processAll() vivo en esta sesión,
    // se resetea y se reclama de nuevo.
    mockClaimPendingBySurveyId.mockResolvedValueOnce(null).mockResolvedValueOnce(entry);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());

    await SyncQueueService.processSurveyNow('survey-1');

    expect(mockResetInFlightToRetryBySurveyId).toHaveBeenCalledWith('survey-1');
    expect(mockClaimPendingBySurveyId).toHaveBeenCalledTimes(2);
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });

  it('no compite consigo mismo: una segunda llamada para el mismo surveyId espera en vez de reclamar', async () => {
    // Primera llamada: entrada pendiente que tarda en "procesarse" (loadDraft
    // no resuelve todavía), simulando que sigue en vuelo.
    let releaseLoadDraft: (value: unknown) => void = () => {};
    const hangingLoadDraft = new Promise((resolve) => {
      releaseLoadDraft = resolve;
    });
    const entry = makeEntry();
    mockClaimPendingBySurveyId.mockResolvedValueOnce(entry);
    mockLoadDraft.mockReturnValueOnce(hangingLoadDraft);
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());

    const firstCall = SyncQueueService.processSurveyNow('survey-1');
    await Promise.resolve();
    await Promise.resolve();

    // Segunda llamada para la misma encuesta, mientras la primera sigue en
    // vuelo: no debe reclamar ni resetear, solo esperar.
    mockGetActiveBySurveyId.mockResolvedValue(null);
    await SyncQueueService.processSurveyNow('survey-1');

    expect(mockClaimPendingBySurveyId).toHaveBeenCalledTimes(1);
    expect(mockResetInFlightToRetryBySurveyId).not.toHaveBeenCalled();

    releaseLoadDraft(makeDraft());
    await firstCall;
  });
});

// ─── processEntry: success path ──────────────────────────────────────────────

describe('processEntry — success', () => {
  it('marks synced when payload is non-empty', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([
      { surveyId: 'survey-1', questionId: 'q1', textValue: 'x' },
    ]);

    await SyncQueueService.processAll();

    expect(mockSubmitResponsesBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkSurveyAsSynced).toHaveBeenCalledWith('survey-1');
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
    expect(mockMarkSyncedDraft).toHaveBeenCalledWith('survey-1');
  });

  it('resets consecutiveNetworkFailures after a successful sync', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);

    await SyncQueueService.processAll();

    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });

  // Spec 104 (etapa C) — `PATCH campaign-sessions/:id/sync` se retiró: una entrada
  // heredada con sesión ya no llama a ninguna ruta de campañas, ni la telemetría
  // lleva `campaignSessionId`.
  it('never calls a campaign-session route, even for a legacy entry with campaignSessionId', async () => {
    const entry = makeEntry({ campaignSessionId: 'session-1' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);

    await SyncQueueService.processAll();

    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
    const urls = mockHttpPost.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('campaign'))).toBe(false);
    for (const [, body] of mockHttpPost.mock.calls) {
      expect(body ?? {}).not.toHaveProperty('campaignSessionId');
    }
  });

  it('materializes a legacy local survey without campaignSessionId nor stepOrder', async () => {
    const entry = makeEntry({ surveyId: 'local_survey_1', campaignSessionId: 'session-1', stepOrder: 2 });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue({ ...makeDraft(), surveyId: 'local_survey_1', farmerId: 'farmer-real-1', campaignSessionId: 'session-1' });
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'real-survey-1', questionId: 'q1' }]);

    await SyncQueueService.processAll();

    expect(mockCreateSurvey).toHaveBeenCalledTimes(1);
    const payload = mockCreateSurvey.mock.calls[0][0];
    expect(payload).toMatchObject({ farmerId: 'farmer-real-1', clientSurveyId: 'local_survey_1' });
    expect(payload).not.toHaveProperty('campaignSessionId');
    expect(payload).not.toHaveProperty('stepOrder');
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });
});

// ─── processEntry: empty payload ─────────────────────────────────────────────

describe('processEntry — empty payload', () => {
  it('marks synced directly when payload is empty (no API calls)', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([]);

    await SyncQueueService.processAll();

    expect(mockSubmitResponsesBatch).not.toHaveBeenCalled();
    expect(mockMarkSurveyAsSynced).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
    expect(mockMarkSyncedDraft).toHaveBeenCalledWith('survey-1');
  });

  it('marks synced directly when draft is not found', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(null);

    await SyncQueueService.processAll();

    expect(mockSubmitResponsesBatch).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });
});

// ─── processEntry: NetworkError ───────────────────────────────────────────────

describe('processEntry — NetworkError', () => {
  it('increments attempts and consecutiveNetworkFailures on NetworkError', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new NetworkError());

    await SyncQueueService.processAll();

    expect(mockIncrementAttempts).toHaveBeenCalledWith(entry.id);
    expect(mockMarkSynced).not.toHaveBeenCalled();
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });

  it('does not markFailedValidation on NetworkError', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new NetworkError());

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });
});

// ─── processEntry: ServerError (4xx) ─────────────────────────────────────────

describe('processEntry — ServerError', () => {
  it('marks failed validation on 4xx ServerError', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new ServerError(422, 'Unprocessable entity'));

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).toHaveBeenCalledWith(entry.id, 'Unprocessable entity');
    expect(mockIncrementAttempts).not.toHaveBeenCalled();
  });

  it('does not increment consecutiveNetworkFailures on ServerError', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new ServerError(400, 'Bad request'));

    await SyncQueueService.processAll();

    // After a ServerError, the failure counter is reset to 0.
    // The next processAll call should NOT bail out early.
    mockDequeueNextPending.mockResolvedValueOnce(makeEntry({ id: 'e2' })).mockResolvedValue(null);
    mockBuildResponsesPayload.mockReturnValue([]);

    await SyncQueueService.processAll();
    expect(mockMarkSynced).toHaveBeenCalledWith('e2');
  });
});

// ─── processEntry: S2 crop extraction ────────────────────────────────────────

describe('processEntry — S2 crop extraction', () => {
  // Spec 104 (etapa C) — `session_crops` queda sin uso: los cultivos de la vista
  // viajan con la identidad cacheada (cacheFarmerIdentity), no con la sesión.
  it('reads the extraction view and caches the crops with the farmer identity after syncing an S2 survey', async () => {
    const entry = makeEntry();
    const crops = [{ cropId: 'crop-1', name: 'café' }];

    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft('inst-s2'));
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument({ code: 'S2' }));
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);
    mockGetExtraction.mockResolvedValue(extractionView({ crops }));

    await SyncQueueService.processAll();

    expect(mockGetExtraction).toHaveBeenCalledWith('survey-1');
    expect(mockExtractCrops).not.toHaveBeenCalled();
    expect(mockCacheFarmerIdentity).toHaveBeenCalledWith(expect.objectContaining({ crops }));
  });

  it('caches the crops the same way when the entry has no campaignSessionId', async () => {
    const entry = makeEntry({ campaignSessionId: undefined });
    const crops = [{ cropId: 'crop-1', name: 'café' }];

    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft('inst-s2'));
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument({ code: 'S2' }));
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);
    mockGetExtraction.mockResolvedValue(extractionView({ crops }));

    await SyncQueueService.processAll();

    expect(mockGetExtraction).toHaveBeenCalledWith('survey-1');
    expect(mockCacheFarmerIdentity).toHaveBeenCalledWith(expect.objectContaining({ crops }));
  });

  it('does not read the extraction for non-S2 instruments', async () => {
    const entry = makeEntry();

    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument()); // no code property
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);

    await SyncQueueService.processAll();

    expect(mockGetExtraction).not.toHaveBeenCalled();
    expect(mockExtractCrops).not.toHaveBeenCalled();
    expect(mockCacheFarmerIdentity).not.toHaveBeenCalled();
  });
});

// ─── processEntry: S1 farmer extraction — provisional cache cleanup (spec 51/96) ─
// Spec 96: el remapeo del id provisional va por alias (`clientFarmerId` de la
// vista de extracción), ya no por documento en `listRecent`.

describe('processEntry — S1 farmer extraction, provisional cache cleanup', () => {
  const PROVISIONAL = 'local_farmer_123';

  function givenS1DraftWithProvisional() {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue({ ...makeDraft('inst-s1'), farmerId: PROVISIONAL });
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument({ code: 'S1' }));
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);
    mockFarmerCacheGet.mockResolvedValue({
      farmerId: PROVISIONAL,
      name: 'Mateo Provisional',
      documentId: '9105558899',
      phone: '3001112233',
      cachedAt: new Date(),
    });
    mockGetExtraction.mockResolvedValue(extractionView({ clientFarmerId: PROVISIONAL }));
    return entry;
  }

  it('removes the provisional farmerCache entry after remapping surveys to the real farmerId', async () => {
    givenS1DraftWithProvisional();

    await SyncQueueService.processAll();

    expect(mockFarmerCacheRemove).toHaveBeenCalledWith(PROVISIONAL);
    expect(farmerCacheStorage.listRecent).not.toHaveBeenCalled();
  });

  it('does not remove anything when the draft carries no provisional farmer', async () => {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft('inst-s1'));
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument({ code: 'S1' }));
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);

    await SyncQueueService.processAll();

    expect(mockFarmerCacheRemove).not.toHaveBeenCalled();
  });

  it('completes the sync even if removing the provisional entry fails', async () => {
    const entry = givenS1DraftWithProvisional();
    mockFarmerCacheRemove.mockRejectedValue(new Error('SQLITE_BUSY'));

    await SyncQueueService.processAll();

    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
    expect(mockMarkSyncedDraft).toHaveBeenCalledWith('survey-1');
  });

  it('caches the real identity via cacheFarmerIdentity with the typed phone, farm and crops', async () => {
    givenS1DraftWithProvisional();
    mockGetExtraction.mockResolvedValue(
      extractionView({
        clientFarmerId: PROVISIONAL,
        crops: [{ cropId: 'crop-1', name: 'Café' }],
      }),
    );

    await SyncQueueService.processAll();

    expect(mockCacheFarmerIdentity).toHaveBeenCalledWith(
      expect.objectContaining({
        farmerId: 'real-farmer-1',
        phone: '3001112233',
        farmName: 'Finca La Esperanza',
        farmId: 'farm-1',
        crops: [{ cropId: 'crop-1', name: 'Café' }],
      }),
    );
  });
});

// ─── S1 documentId collision discovered only while syncing (spec 68, Fase 5) ──
// Criterio 12: nunca fusionar en silencio; resolver como "registrar aparte"
// automáticamente (única opción reversible sin encuestador presente); la
// entrada de la cola no queda marcada como fallida.

describe('processEntry — S1 documentId collision on sync (spec 68)', () => {
  const collisionView = () =>
    extractionView({
      status: 'collision',
      farmerId: null,
      farmerName: null,
      collision: {
        documentId: '9105558899',
        submittedName: 'Karol Vanessa Quintero Marin',
        existingFarmer: { farmerId: 'real-farmer-santiago', name: 'Santiago Suarez Cortes' },
      },
    });

  const karolAlias = {
    farmer: { farmerId: 'real-farmer-karol', name: 'Karol Vanessa Quintero Marin', documentId: '9105558899' },
    existed: false,
  };

  function givenS1Draft(extra: Record<string, unknown> = {}) {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue({ ...makeDraft('inst-s1'), ...extra });
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument({ code: 'S1' }));
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1', textValue: 'x' }]);
    return entry;
  }

  it('resolves as separate_person and does not mark the entry as failed', async () => {
    const entry = givenS1Draft();
    mockGetExtraction.mockResolvedValue(collisionView());
    mockExtractFarmer.mockResolvedValueOnce(karolAlias);

    await SyncQueueService.processAll();

    expect(mockExtractFarmer).toHaveBeenCalledTimes(1);
    expect(mockExtractFarmer).toHaveBeenCalledWith('survey-1', { resolution: 'separate_person' });
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
    expect(mockMarkSyncedDraft).toHaveBeenCalledWith('survey-1');
  });

  it('still remaps the provisional farmerCache entry after resolving the collision', async () => {
    givenS1Draft({ farmerId: 'local_farmer_karol' });
    mockFarmerCacheGet.mockResolvedValue({
      farmerId: 'local_farmer_karol',
      name: 'Karol Vanessa Quintero Marin',
      documentId: '9105558899',
      cachedAt: new Date(),
    });
    mockGetExtraction.mockResolvedValue(collisionView());
    mockExtractFarmer.mockResolvedValueOnce(karolAlias);

    await SyncQueueService.processAll();

    // El remapeo sigue funcionando: la identidad provisional se resuelve contra
    // el productor REAL creado por "separate_person" (Karol), nunca contra el
    // que ya tenía el documento (Santiago).
    expect(mockFarmerCacheRemove).toHaveBeenCalledWith('local_farmer_karol');
    expect(mockCacheFarmerIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ farmerId: 'real-farmer-karol' }),
    );
  });

  it('does not mark the entry failed when the extraction read fails with a server error (spec 96, D-96-6)', async () => {
    const entry = givenS1Draft();
    mockGetExtraction.mockRejectedValue(new Error('boom'));

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith(entry.id);
  });
});

// ─── resolveLocalSessions (spec 47) → retirado en el spec 104 (etapa C) ────────

describe('sesiones de campaña locales (spec 104, etapa C)', () => {
  it('ya no registra sesiones provisionales: processAll no llama a ninguna ruta de campañas', async () => {
    await SyncQueueService.processAll();

    const urls = mockHttpPost.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('campaign'))).toBe(false);
  });
});

// ─── resetNetworkFailures ─────────────────────────────────────────────────────

describe('resetNetworkFailures', () => {
  it('allows processAll to run again after resetting the failure counter', async () => {
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(new NetworkError());

    for (let i = 0; i < 5; i++) {
      mockDequeueNextPending.mockResolvedValueOnce(makeEntry({ id: `fail-${i}` }));
      await SyncQueueService.processAll();
    }

    // Confirm blocked
    const callsBefore = mockDequeueNextPending.mock.calls.length;
    await SyncQueueService.processAll();
    expect(mockDequeueNextPending.mock.calls.length).toBe(callsBefore);

    // Reset and verify processing resumes
    SyncQueueService.resetNetworkFailures();
    mockDequeueNextPending.mockResolvedValueOnce(makeEntry({ id: 'after-reset' })).mockResolvedValue(null);
    mockBuildResponsesPayload.mockReturnValue([]);

    await SyncQueueService.processAll();
    expect(mockMarkSynced).toHaveBeenCalledWith('after-reset');
  });
});

// ─── processEntry — farm-plot (spec 29) ──────────────────────────────────────
//
// Escrito retroactivamente (2026-08-21): processFarmPlotEntry() no tenía
// ninguna prueba, hallazgo M-2 de `@reviewer`
// (docs/reports/auditorias/29-auditoria-mobile-development-lote-merges.md).
// Cubre también la guarda de idempotencia agregada el mismo día (evita
// duplicar el lote en el backend si la entrada se reprocesa).

describe('processEntry — farm-plot', () => {
  it('crea el lote en el backend y marca todo synced cuando el borrador está en draft', async () => {
    const entry = makeEntry({ id: 'plot-entry-1', surveyId: 'plot-1', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    const draft = makeFarmPlotDraft();
    mockFarmPlotLoadDraft.mockResolvedValue(draft);

    await SyncQueueService.processAll();

    expect(mockCreateFarmPlot).toHaveBeenCalledWith({
      farmId: draft.farmId,
      name: draft.name,
      description: draft.description,
      area: draft.area,
      capturedOffline: draft.capturedOffline,
      polygon: draft.polygon,
    });
    expect(mockFarmPlotMarkSynced).toHaveBeenCalledWith('plot-1');
    expect(mockMarkSynced).toHaveBeenCalledWith('plot-entry-1');
  });

  it('marca la entrada synced sin crear nada si el borrador ya no existe localmente', async () => {
    const entry = makeEntry({ id: 'plot-entry-2', surveyId: 'plot-missing', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockFarmPlotLoadDraft.mockResolvedValue(null);

    await SyncQueueService.processAll();

    expect(mockCreateFarmPlot).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith('plot-entry-2');
  });

  it('no vuelve a crear el lote si ya está synced localmente (guarda de idempotencia)', async () => {
    const entry = makeEntry({ id: 'plot-entry-3', surveyId: 'plot-1', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockFarmPlotLoadDraft.mockResolvedValue(makeFarmPlotDraft({ status: 'synced' }));

    await SyncQueueService.processAll();

    expect(mockCreateFarmPlot).not.toHaveBeenCalled();
    expect(mockMarkSynced).toHaveBeenCalledWith('plot-entry-3');
  });

  it('deja la entrada para reintentar ante un error de red, sin marcar fallo de validación', async () => {
    const entry = makeEntry({ id: 'plot-entry-4', surveyId: 'plot-1', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockFarmPlotLoadDraft.mockResolvedValue(makeFarmPlotDraft());
    mockCreateFarmPlot.mockRejectedValue(new NetworkError());

    await SyncQueueService.processAll();

    expect(mockFarmPlotMarkSynced).not.toHaveBeenCalled();
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
    expect(mockMarkSynced).not.toHaveBeenCalledWith('plot-entry-4');
  });

  it('marca fallo de validación ante un error no relacionado con la red', async () => {
    const entry = makeEntry({ id: 'plot-entry-5', surveyId: 'plot-1', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockFarmPlotLoadDraft.mockResolvedValue(makeFarmPlotDraft());
    mockCreateFarmPlot.mockRejectedValue(new Error('polygon must have at least 3 points'));

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).toHaveBeenCalledWith(
      'plot-entry-5',
      expect.stringContaining('polygon must have at least 3 points'),
    );
    expect(mockMarkSynced).not.toHaveBeenCalledWith('plot-entry-5');
  });
});

// ─── processEntry — skip-step heredado (spec 70 → spec 104, etapa C) ──────────
//
// El salto de paso de campaña hecho sin conexión se enviaba a
// POST /api/surveys/skip-step. La etapa C del spec 104 retiró esa ruta: una
// entrada 'skip-step' que quedó en la cola de una tableta no tiene a dónde ir.
// No lleva respuestas (no se pierde nada), así que queda en failed_validation con
// un mensaje explícito, sin red y sin reintentos.

describe('processEntry — skip-step heredado (spec 104, etapa C)', () => {
  it('queda en failed_validation con un mensaje explícito, sin llamar al backend', async () => {
    const entry = makeEntry({
      id: 'skip-entry-1',
      surveyId: 'skip-draft-1',
      campaignSessionId: 'session-1',
      stepOrder: 3,
      instrumentId: 'inst-1',
      itemType: 'skip-step',
    });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).toHaveBeenCalledWith('skip-entry-1', LEGACY_SKIP_STEP_RETIRED);
    expect(mockMarkSynced).not.toHaveBeenCalledWith('skip-entry-1');
    expect(mockLoadDraft).not.toHaveBeenCalled();
    expect(mockHttpPost).not.toHaveBeenCalled();
    expect(mockIncrementAttempts).not.toHaveBeenCalled();
  });

  it('no corta la corrida: la entrada siguiente se procesa igual', async () => {
    const skip = makeEntry({ id: 'skip-entry-2', surveyId: 'skip-draft-2', itemType: 'skip-step' });
    const survey = makeEntry({ id: 'entry-after-skip', campaignSessionId: undefined });
    mockDequeueNextPending
      .mockResolvedValueOnce(skip)
      .mockResolvedValueOnce(survey)
      .mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).toHaveBeenCalledWith('skip-entry-2', LEGACY_SKIP_STEP_RETIRED);
    expect(mockMarkSynced).toHaveBeenCalledWith('entry-after-skip');
  });

  // Spec 88 — regresión del congelamiento encontrado en la ronda manual del
  // test-088 (2026-09-21): si el bucle vuelve a pedir la más antigua sin
  // excluir las ya atendidas, una entrada que vuelve a `pending` se recibe para
  // siempre y bloquea el hilo de JS. Se simula la cola real:
  // `dequeueNextPending(excluidas)` respeta la lista de exclusión.
  it('no gira indefinidamente cuando una entrada vuelve a quedar pendiente', async () => {
    const entry = makeEntry({
      id: 'entry-aplazada',
      surveyId: 'draft-aplazado',
      campaignSessionId: 'local_session_sin_resolver',
      itemType: 'survey',
    });

    let entregas = 0;
    mockDequeueNextPending.mockImplementation(async (excluidas: string[] = []) => {
      entregas += 1;
      if (entregas > 20) return null;
      return excluidas.includes(entry.id) ? null : entry;
    });

    await SyncQueueService.processAll();

    expect(entregas).toBeLessThanOrEqual(2);
  });
});


// ─── Spec 86 (CA-7): 401 y 429 dejan el ítem pendiente, no fallido ───────────

describe('processEntry — 401 y 429 no destruyen pendientes (spec 86)', () => {
  const mockResetById = syncQueueStorage.resetInFlightToRetryById as jest.Mock;

  // Un `mockResolvedValueOnce` sin consumir (el 401 corta el grupo antes de pedir
  // la siguiente entrada) no debe filtrarse al caso siguiente.
  beforeEach(() => {
    mockDequeueNextPending.mockReset();
    mockDequeueNextPending.mockResolvedValue(null);
  });

  function arrangeSurveyEntryFailingWith(error: Error) {
    const entry = makeEntry();
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(error);
    return entry;
  }

  it('un 401 (AuthRequiredError) devuelve la entrada a pendiente sin marcarla fallida ni sumar intentos', async () => {
    const entry = arrangeSurveyEntryFailingWith(
      new AuthRequiredError({ kind: 'expired', token: 'token-1', serverDateMs: Date.now() }),
    );

    await SyncQueueService.processAll();

    expect(mockResetById).toHaveBeenCalledWith(entry.id);
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
    expect(mockIncrementAttempts).not.toHaveBeenCalled();
  });

  it('un 401 corta el grupo del dueño: no sigue con la siguiente entrada', async () => {
    const first = makeEntry({ id: 'e1' });
    const second = makeEntry({ id: 'e2' });
    mockDequeueNextPending
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockRejectedValue(
      new AuthRequiredError({ kind: 'expired', token: 'token-1', serverDateMs: Date.now() }),
    );

    await SyncQueueService.processAll();

    expect(mockSubmitResponsesBatch).toHaveBeenCalledTimes(1);
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });

  it('un 429 deja la entrada pendiente sin marcarla fallida ni sumar intentos', async () => {
    const entry = arrangeSurveyEntryFailingWith(new ServerError(429, 'Too Many Requests'));

    await SyncQueueService.processAll();

    expect(mockResetById).toHaveBeenCalledWith(entry.id);
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
    expect(mockIncrementAttempts).not.toHaveBeenCalled();
  });

  it('un 403 sigue siendo failed_validation', async () => {
    const entry = arrangeSurveyEntryFailingWith(new ServerError(403, 'Forbidden'));

    await SyncQueueService.processAll();

    expect(mockMarkFailedValidation).toHaveBeenCalledWith(entry.id, 'Forbidden');
  });

  // Spec 104 (etapa C) — el caso «una sesión provisional con 401 NO se marca
  // fallida» se retiró: la sync ya no registra sesiones de campaña.
});


// ─── Spec 86 (M5): 401/429 también en skip-step, lote, consentimiento y dueños ──

describe('processEntry — 401/429 en los demás tipos de ítem y dueños (spec 86)', () => {
  const mockResetById = syncQueueStorage.resetInFlightToRetryById as jest.Mock;
  const authError = () =>
    new AuthRequiredError({ kind: 'expired', token: 'token-1', serverDateMs: Date.now() });

  beforeEach(() => {
    mockDequeueNextPending.mockReset();
    mockDequeueNextPending.mockResolvedValue(null);
  });

  // Spec 104 (etapa C) — skip-step ya no sale a la red: no hay 401 posible.
  it('skip-step heredado: no envía nada, así que tampoco puede recibir un 401', async () => {
    const entry = makeEntry({
      id: 'skip-1', surveyId: 'skip-draft', stepOrder: 2, instrumentId: 'inst-1', itemType: 'skip-step',
    });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);

    await SyncQueueService.processAll();

    expect(mockResetById).not.toHaveBeenCalledWith('skip-1');
    expect(mockMarkFailedValidation).toHaveBeenCalledWith('skip-1', LEGACY_SKIP_STEP_RETIRED);
    expect(mockIncrementAttempts).not.toHaveBeenCalled();
  });

  it('farm-plot: un 429 deja la entrada pendiente', async () => {
    const entry = makeEntry({ id: 'plot-1', surveyId: 'plot-x', itemType: 'farm-plot' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    mockFarmPlotLoadDraft.mockResolvedValue(makeFarmPlotDraft());
    mockCreateFarmPlot.mockRejectedValueOnce(new ServerError(429, 'Too Many Requests'));

    await SyncQueueService.processAll();

    expect(mockResetById).toHaveBeenCalledWith('plot-1');
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });

  it('consentimiento: un 401 deja la entrada pendiente y NO marca la constancia como fallida', async () => {
    const entry = makeEntry({ id: 'consent-1', surveyId: 'consent-local', itemType: 'consent' });
    mockDequeueNextPending.mockResolvedValueOnce(entry).mockResolvedValue(null);
    (consentRecordStore.get as jest.Mock).mockResolvedValue({
      id: 'consent-local',
      status: 'pending',
      // Spec 104 (etapa C) — sin el ancla de sesión, la constancia se ancla al productor.
      farmerId: 'farmer-real-1',
      consentDocumentId: 'doc-1',
      respondentName: 'Ana',
      acceptedDataProcessing: true,
      acceptedPhoto: false,
      acceptedAudio: false,
      acceptedVideo: false,
      acceptedFollowUpContact: false,
      acceptedAt: new Date(),
    });
    (submitConsent as jest.Mock).mockRejectedValueOnce(authError());

    await SyncQueueService.processAll();

    expect(mockResetById).toHaveBeenCalledWith('consent-1');
    expect(consentRecordStore.markFailed).not.toHaveBeenCalled();
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });

  it('cada dueño sale con su propio token, aunque sea el usuario activo', async () => {
    (syncQueueStorage.listPendingOwners as jest.Mock).mockResolvedValueOnce(['user-1', 'user-2']);
    (secureStorage.getTokenFor as jest.Mock).mockImplementation(async (id: string) => `token-of-${id}`);
    mockDequeueNextPending
      .mockResolvedValueOnce(makeEntry({ id: 'e-u1', ownerUserId: 'user-1' }))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeEntry({ id: 'e-u2', surveyId: 'survey-2', ownerUserId: 'user-2' }))
      .mockResolvedValue(null);
    mockLoadDraft.mockResolvedValue(makeDraft());
    mockInstrumentCacheGet.mockResolvedValue(makeInstrument());
    mockBuildResponsesPayload.mockReturnValue([{ surveyId: 'survey-1', questionId: 'q1' }]);
    mockSubmitResponsesBatch.mockResolvedValue(undefined);

    await SyncQueueService.processAll();

    const tokens = mockSubmitResponsesBatch.mock.calls.map((c) => c[1]);
    expect(tokens).toEqual([{ authToken: 'token-of-user-1' }, { authToken: 'token-of-user-2' }]);
    (secureStorage.getTokenFor as jest.Mock).mockResolvedValue('token-1');
  });

  it('un dueño sin token no bloquea a los demás y no se le envía nada', async () => {
    (syncQueueStorage.listPendingOwners as jest.Mock).mockResolvedValueOnce(['user-1', 'user-ghost']);
    (secureStorage.getTokenFor as jest.Mock).mockImplementation(async (id: string) =>
      id === 'user-ghost' ? null : 'token-1',
    );
    mockDequeueNextPending.mockResolvedValueOnce(null);

    await SyncQueueService.processAll();

    expect(mockDequeueNextPending).not.toHaveBeenCalledWith(expect.anything(), 'user-ghost');
    (secureStorage.getTokenFor as jest.Mock).mockResolvedValue('token-1');
  });

  it('CA-17: sin ningún token no se envía nada y nada pasa a fallido', async () => {
    (secureStorage.getActiveUserId as jest.Mock).mockResolvedValueOnce(null);
    (syncQueueStorage.listPendingOwners as jest.Mock).mockResolvedValueOnce([null]);
    (pendingSessionStorage.listPending as jest.Mock).mockResolvedValue([]);

    await SyncQueueService.processAll();

    expect(mockDequeueNextPending).not.toHaveBeenCalled();
    expect(mockSubmitResponsesBatch).not.toHaveBeenCalled();
    expect(mockMarkFailedValidation).not.toHaveBeenCalled();
  });
});
