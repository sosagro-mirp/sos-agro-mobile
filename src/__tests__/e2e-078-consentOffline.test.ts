/**
 * Spec 78 — Consentimiento informado, rama offline de la app móvil.
 *
 * Cubre los criterios de aceptación 3, 4, 8 y 9 de
 * `spec/78_consentimiento_informado_tratamiento_datos.md`. Lo visual (texto
 * completo legible, banner de sin conexión, escalado de fuente) se verifica en
 * `docs/testing/test-078-consentimiento-informado.md`, casos TC-078-010 a
 * TC-078-013.
 *
 * ARRANCA EN ROJO: `src/lib/hasValidConsent.ts`,
 * `src/storage/consentDocumentCache.ts` y `src/storage/consentRecordStore.ts`
 * todavía no existen (Fases 6 y 7), y `sync_queue` todavía no admite
 * `itemType: 'consent'`.
 *
 * Nota de entorno: los casos que dependen de transiciones de conectividad se
 * repiten en APK `preview` — Expo Go no reproduce con fidelidad la secuencia de
 * eventos de NetInfo (ver `mobile/CLAUDE.md`, nota del spec 52).
 *
 * **Cambio de alcance (2026-08-28):** el consentimiento deja de bloquear
 * `pre-survey.tsx → orchestrator`; se abre desde un `ConsentModal` superpuesto
 * al orquestador (Fases 14-15), controlado por `store.consentPending`. Los
 * tests de este archivo (`hasValidConsent`, `buildConsentSyncPayload`,
 * `remapConsentSessionId`, `orderConsentBeforeSurveys`) prueban lógica pura
 * que **no dependía de cuándo se dispara la pantalla** — ninguno requiere
 * reescritura. `orderConsentBeforeSurveys` en particular ya no puede asumir
 * que la entrada `'consent'' sea la primera de la cola de esa sesión (ahora
 * puede encolarse a mitad de sesión), pero eso es justo lo que ya prueba: que
 * se reordena, no que ya venía ordenada. Los tests de `ConsentModal` y del
 * hook `useSubmitConsent` (Fase 14, nuevos) quedan pendientes de escribirse
 * cuando esos módulos existan — no se fabrican aquí contra código que aún no
 * se diseñó a nivel de implementación.
 *
 * **Spec 104 (etapa C):** el ancla `sessionId` (sesión de campaña) se retiró con
 * `src/sync/consentSync.ts`, `ConsentModal` y `useSubmitConsent`. Los criterios
 * 3 y 8 se prueban ahora sobre `buildAnchoredConsentPayload` y
 * `resolveConsentAnchorForSync` (`src/lib/consentAnchor.ts`, spec 103), que son
 * lo que de verdad viaja por la cola. El bloque `orderConsentBeforeSurveys`
 * (orden constancia → encuestas dentro de una sesión) se quitó: sin sesiones ya
 * no hay grupo que ordenar y la función no tenía llamadores.
 */

import { hasValidConsent } from '../lib/hasValidConsent';
import { buildAnchoredConsentPayload, resolveConsentAnchorForSync } from '../lib/consentAnchor';

const ACTIVE_VERSION = '1.1';
const FARMER_ID = '33333333-3333-4333-8333-333333333333';
const LOCAL_SURVEY_ID = 'local_survey_9f3c1a80-0000-4000-8000-000000000001';
const REAL_SURVEY_ID = '55555555-5555-4555-8555-555555555555';

describe('hasValidConsent — vigencia evaluada sin red (spec 78)', () => {
  // Criterio 4, rama offline
  it('es válido cuando el agricultor cacheado aceptó la versión activa', () => {
    expect(
      hasValidConsent(
        { consentVersion: ACTIVE_VERSION, consentedAt: new Date('2026-08-20T10:00:00Z') },
        ACTIVE_VERSION,
      ),
    ).toBe(true);
  });

  // Criterio 5, rama offline
  it('deja de ser válido cuando la versión activa cacheada es posterior', () => {
    expect(
      hasValidConsent(
        { consentVersion: '1.0', consentedAt: new Date('2026-08-01T10:00:00Z') },
        ACTIVE_VERSION,
      ),
    ).toBe(false);
  });

  it('no es válido si el agricultor cacheado no tiene consentimiento registrado', () => {
    expect(hasValidConsent({}, ACTIVE_VERSION)).toBe(false);
  });

  it('ante versión activa desconocida exige el consentimiento en vez de asumirlo', () => {
    expect(
      hasValidConsent({ consentVersion: ACTIVE_VERSION, consentedAt: new Date() }, null),
    ).toBe(false);
  });
});

describe('buildAnchoredConsentPayload — lo que viaja en la cola', () => {
  const record = (acceptedAt: Date, multimedia: { photo: boolean; audio: boolean; video: boolean }) => ({
    consentDocumentId: '44444444-4444-4444-8444-444444444444',
    respondentName: 'Nombre de prueba',
    acceptedDataProcessing: true,
    acceptedPhoto: multimedia.photo,
    acceptedAudio: multimedia.audio,
    acceptedVideo: multimedia.video,
    acceptedFollowUpContact: false,
    acceptedAt,
  });

  // Criterio 3
  it('conserva las tres autorizaciones multimedia por separado', () => {
    const payload = buildAnchoredConsentPayload(
      record(new Date('2026-08-20T09:15:00.000Z'), { photo: true, audio: false, video: false }),
      { farmerId: FARMER_ID },
    );

    expect(payload).toMatchObject({
      farmerId: FARMER_ID,
      acceptedPhoto: true,
      acceptedAudio: false,
      acceptedVideo: false,
    });
    expect(payload).not.toHaveProperty('sessionId');
  });

  // Criterio 8 — la fecha que vale es la del momento en que se aceptó offline
  it('envía la fecha de aceptación original, no la del momento de sincronizar', () => {
    const acceptedAt = new Date('2026-08-20T09:15:00.000Z');
    const payload = buildAnchoredConsentPayload(
      record(acceptedAt, { photo: false, audio: false, video: false }),
      { farmerId: FARMER_ID },
    );

    expect(payload.acceptedAt).toBe(acceptedAt.toISOString());
  });
});

describe('resolveConsentAnchorForSync — el backend nunca ve un ancla provisional', () => {
  // Criterio 8
  it('traduce la encuesta ancla local a su id real antes de enviar', async () => {
    const outcome = await resolveConsentAnchorForSync(
      { surveyId: LOCAL_SURVEY_ID },
      { backendSurveyIdOf: async () => REAL_SURVEY_ID },
    );

    expect(outcome).toEqual({ kind: 'ready', anchor: { surveyId: REAL_SURVEY_ID } });
  });

  it('difiere la entrada si la encuesta ancla todavía no existe en el backend', async () => {
    const outcome = await resolveConsentAnchorForSync(
      { surveyId: LOCAL_SURVEY_ID },
      { backendSurveyIdOf: async () => null },
    );

    expect(outcome.kind).toBe('defer');
  });

  it('difiere la entrada si el productor sigue siendo provisional', async () => {
    const outcome = await resolveConsentAnchorForSync(
      { farmerId: 'local_farmer_1' },
      { backendSurveyIdOf: async () => null },
    );

    expect(outcome.kind).toBe('defer');
  });
});
