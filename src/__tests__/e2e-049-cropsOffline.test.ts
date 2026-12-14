/**
 * Spec 49 — Bug A: resolución de cultivos offline.
 *
 * Cubría los criterios 1, 2 y 3 de
 * `spec/49_correccion_identidad_offline_agricultor_cultivos.md`: los marcadores
 * Sí/No `crop.<x>` del S2 se resolvían por nombre (normalizado) contra el
 * catálogo `availableCrops` de la campaña en caché.
 *
 * Spec 104 (etapa C) — las campañas se retiraron y con ellas ese catálogo en el
 * dispositivo. Sin conexión el cultivo sale solo de la pregunta de opción
 * `farm.crops` del Registro (S_REG): `metadataId` = cropId y el texto de la
 * opción es el nombre del catálogo, con tildes y eñes tal cual. Los marcadores
 * Sí/No del S2 heredado se omiten sin conexión (el backend los resuelve al
 * sincronizar). Los casos se reescribieron con los mismos valores reales de
 * producción.
 *
 *   systemField (seed del instrumento)  →  nombre en catálogo TypeOfCrop
 *   ─────────────────────────────────────────────────────────────────────
 *   crop.cacao                          →  Cacao
 *   crop.cafe                           →  Café
 *   crop.cannabis                       →  Cannabis
 *   crop.canamo                         →  Cáñamo
 */

// ─── Mock declarations (hoisted before imports) ───────────────────────────────

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(() => 'eq-expr'),
  and: jest.fn(() => 'and-expr'),
  inArray: jest.fn(() => 'inarray-expr'),
}));

jest.mock('../storage/db/schema', () => ({
  surveys: {
    id: 'surveys.id',
    instrumentId: 'surveys.instrumentId',
    campaignSessionId: 'surveys.campaignSessionId',
    status: 'surveys.status',
  },
  responses: {
    surveyId: 'responses.surveyId',
    questionId: 'responses.questionId',
    booleanValue: 'responses.booleanValue',
  },
}));

jest.mock('../storage/db/db', () => {
  const mockChain = {
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    get: jest.fn(),
    all: jest.fn(),
  };
  return {
    db: { select: jest.fn(() => mockChain) },
    __chain: mockChain,
  };
});

jest.mock('../storage/instrumentCache', () => ({
  instrumentCacheStorage: { get: jest.fn() },
}));


// ─── Import SUT and mocked modules ───────────────────────────────────────────

import { extractCropsOffline } from '../lib/extractCropsOffline';
import { instrumentCacheStorage } from '../storage/instrumentCache';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __chain: dbChain } = require('../storage/db/db');
const mockGet = dbChain.get as jest.Mock;
const mockAll = dbChain.all as jest.Mock;

const mockInstrumentCacheGet = instrumentCacheStorage.get as jest.Mock;

// ─── Fixtures: valores reales de producción ──────────────────────────────────

const SURVEY_ID = 'survey-sreg-1';
const INSTRUMENT_ID = 'inst-sreg';
const CROPS_QUESTION_ID = 'q-farm-crops';

/** Catálogo TypeOfCrop tal como lo seedea el backend. */
const PRODUCTION_CATALOG = [
  { cropId: 'crop-cacao-uuid', name: 'Cacao' },
  { cropId: 'crop-cafe-uuid', name: 'Café' },
  { cropId: 'crop-cannabis-uuid', name: 'Cannabis' },
  { cropId: 'crop-canamo-uuid', name: 'Cáñamo' },
];

/** systemField de los marcadores Sí/No del S2 heredado en producción. */
const PRODUCTION_CROP_FLAGS = {
  'q-cacao': 'crop.cacao',
  'q-cafe': 'crop.cafe',
  'q-cannabis': 'crop.cannabis',
  'q-canamo': 'crop.canamo',
};

/** S_REG con la pregunta `farm.crops` (una opción por cultivo del catálogo). */
function makeRegistroInstrument(extraFields: Record<string, string> = {}) {
  return {
    instrumentId: INSTRUMENT_ID,
    sections: [
      {
        sectionId: 'sec-1',
        questions: [
          {
            questionId: CROPS_QUESTION_ID,
            systemField: 'farm.crops',
            options: PRODUCTION_CATALOG.map((c) => ({
              optionId: `opt-${c.cropId}`,
              text: c.name,
              value: null,
              metadataId: c.cropId,
            })),
          },
          ...Object.entries(extraFields).map(([questionId, systemField]) => ({ questionId, systemField })),
        ],
      },
    ],
  };
}

/** La encuesta existe, el S_REG está en caché y `chosen` son los cultivos elegidos. */
function arrangeScenario(chosenCropIds: string[], extraResponses: { questionId: string; optionId: string | null }[] = []) {
  mockGet.mockResolvedValue({ instrumentId: INSTRUMENT_ID });
  mockInstrumentCacheGet.mockResolvedValue(makeRegistroInstrument(PRODUCTION_CROP_FLAGS));
  mockAll.mockResolvedValue([
    ...chosenCropIds.map((cropId) => ({ questionId: CROPS_QUESTION_ID, optionId: `opt-${cropId}` })),
    ...extraResponses,
  ]);
}

beforeEach(() => {
  jest.clearAllMocks();
  dbChain.from.mockReturnThis();
  dbChain.where.mockReturnThis();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('spec49 / Bug A (spec 104, etapa C) — extractCropsOffline con valores de producción', () => {
  it('resuelve "Café" con su tilde desde la opción de farm.crops', async () => {
    arrangeScenario(['crop-cafe-uuid']);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([{ cropId: 'crop-cafe-uuid', name: 'Café' }]);
  });

  it('resuelve "Cáñamo" (tilde + ñ + mayúscula) desde la opción de farm.crops', async () => {
    arrangeScenario(['crop-canamo-uuid']);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([{ cropId: 'crop-canamo-uuid', name: 'Cáñamo' }]);
  });

  it('resuelve los cuatro cultivos de producción cuando se eligen todos', async () => {
    arrangeScenario(PRODUCTION_CATALOG.map((c) => c.cropId));

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toHaveLength(4);
    expect(result).toEqual(expect.arrayContaining(PRODUCTION_CATALOG));
  });

  it('devuelve solo los cultivos elegidos, no todos los del instrumento', async () => {
    arrangeScenario(['crop-cafe-uuid']);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([{ cropId: 'crop-cafe-uuid', name: 'Café' }]);
  });

  it('omite los marcadores Sí/No crop.* sin conexión: ya no hay catálogo de campaña para resolverlos', async () => {
    arrangeScenario([], [
      { questionId: 'q-cafe', optionId: null },
      { questionId: 'q-canamo', optionId: null },
    ]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
  });
});
