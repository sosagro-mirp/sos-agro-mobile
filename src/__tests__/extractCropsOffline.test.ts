/**
 * Unit tests for extractCropsOffline.
 *
 * All external collaborators (DB, instrument cache) are mocked.
 *
 * Spec 104 (etapa C) — sin campañas ya no hay catálogo `availableCrops` en el
 * dispositivo: el cultivo sale solo de la pregunta de opción `farm.crops` /
 * `farm.mainCrop` (opción con `metadataId` = cropId y su texto como nombre). Las
 * preguntas Sí/No `farm.hasCrop.*` / `crop.*` del S2 heredado se omiten sin
 * conexión. Los casos que resolvían por nombre contra la caché de campañas se
 * reescribieron en ese sentido.
 */

// ─── Mock declarations (hoisted before imports) ───────────────────────────────

jest.mock('drizzle-orm', () => ({
  eq: jest.fn(() => 'eq-expr'),
  and: jest.fn(() => 'and-expr'),
  inArray: jest.fn(() => 'inarray-expr'),
}));

jest.mock('../storage/db/schema', () => ({
  surveys: { id: 'surveys.id', instrumentId: 'surveys.instrumentId', campaignSessionId: 'surveys.campaignSessionId', status: 'surveys.status' },
  responses: { surveyId: 'responses.surveyId', questionId: 'responses.questionId', booleanValue: 'responses.booleanValue' },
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

// Access the db chain via the __chain export added by the mock factory
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { __chain: dbChain } = require('../storage/db/db');
const mockGet = dbChain.get as jest.Mock;
const mockAll = dbChain.all as jest.Mock;

const mockInstrumentCacheGet = instrumentCacheStorage.get as jest.Mock;

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SURVEY_ID = 'survey-1';
const INSTRUMENT_ID = 'inst-1';
const MAIN_CROP_QUESTION_ID = 'q-main-crop';

const CAFE = { cropId: 'crop-cafe', name: 'Café' };
const CACAO = { cropId: 'crop-cacao', name: 'Cacao' };

function makeRegistroInstrument(opts: {
  mainCropField?: string;
  cropFields?: Record<string, string>;
  mainCropOptions?: { optionId: string; text?: string; metadataId?: string | null }[];
  extraQuestions?: {
    questionId: string;
    systemField?: string;
    options?: { optionId: string; text?: string; metadataId?: string | null }[];
  }[];
}) {
  const cropQuestions = Object.entries(opts.cropFields ?? {}).map(([questionId, systemField]) => ({
    questionId,
    systemField,
  }));
  const mainCropQuestion = opts.mainCropOptions
    ? [
        {
          questionId: MAIN_CROP_QUESTION_ID,
          systemField: opts.mainCropField ?? 'farm.crops',
          options: opts.mainCropOptions.map((o) => ({ text: o.optionId, value: null, ...o })),
        },
      ]
    : [];
  return {
    instrumentId: INSTRUMENT_ID,
    sections: [
      {
        sectionId: 's1',
        questions: [...cropQuestions, ...mainCropQuestion, ...(opts.extraQuestions ?? [])],
      },
    ],
  };
}

// ─── Test isolation ───────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  dbChain.from.mockReturnThis();
  dbChain.where.mockReturnThis();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('extractCropsOffline', () => {
  it('returns [] when survey row is not found', async () => {
    mockGet.mockResolvedValue(undefined);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
    expect(mockInstrumentCacheGet).not.toHaveBeenCalled();
  });

  it('returns [] when instrument is not in cache', async () => {
    mockGet.mockResolvedValue({ instrumentId: INSTRUMENT_ID });
    mockInstrumentCacheGet.mockResolvedValue(null);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
    expect(mockAll).not.toHaveBeenCalled();
  });

  it('omite las preguntas Sí/No de cultivo (sin catálogo de campaña no hay cómo resolverlas)', async () => {
    mockGet.mockResolvedValue({ instrumentId: INSTRUMENT_ID });
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({ cropFields: { 'q-cafe': 'farm.hasCrop.cafe', 'q-cacao': 'crop.cacao' } }),
    );
    mockAll.mockResolvedValue([
      { questionId: 'q-cafe', optionId: null },
      { questionId: 'q-cacao', optionId: null },
    ]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
  });
});

describe('extractCropsOffline — farm.crops (opción con metadataId = cropId)', () => {
  beforeEach(() => {
    mockGet.mockResolvedValue({ instrumentId: INSTRUMENT_ID });
  });

  it('resuelve el cultivo con el cropId (metadataId) y el texto de la opción elegida', async () => {
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({
        mainCropOptions: [
          { optionId: 'opt-cafe', text: CAFE.name, metadataId: CAFE.cropId },
          { optionId: 'opt-cacao', text: CACAO.name, metadataId: CACAO.cropId },
        ],
      }),
    );
    mockAll.mockResolvedValue([{ questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-cacao' }]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([CACAO]);
  });

  it('acepta la clave vieja farm.mainCrop (spec 97)', async () => {
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({
        mainCropField: 'farm.mainCrop',
        mainCropOptions: [{ optionId: 'opt-cafe', text: CAFE.name, metadataId: CAFE.cropId }],
      }),
    );
    mockAll.mockResolvedValue([{ questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-cafe' }]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([CAFE]);
  });

  it('resuelve varias respuestas de opción y las deduplica', async () => {
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({
        mainCropOptions: [
          { optionId: 'opt-cafe', text: CAFE.name, metadataId: CAFE.cropId },
          { optionId: 'opt-cafe-2', text: CAFE.name, metadataId: CAFE.cropId },
          { optionId: 'opt-cacao', text: CACAO.name, metadataId: CACAO.cropId },
        ],
      }),
    );
    mockAll.mockResolvedValue([
      { questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-cafe' },
      { questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-cafe-2' },
      { questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-cacao' },
    ]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining([CAFE, CACAO]));
  });

  it('devuelve [] cuando la opción elegida no tiene metadataId', async () => {
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({
        mainCropOptions: [{ optionId: 'opt-otro', metadataId: null }],
      }),
    );
    mockAll.mockResolvedValue([{ questionId: MAIN_CROP_QUESTION_ID, optionId: 'opt-otro' }]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
  });

  it('ignora opciones con metadataId de preguntas cuyo systemField no es de cultivo', async () => {
    mockInstrumentCacheGet.mockResolvedValue(
      makeRegistroInstrument({
        extraQuestions: [
          {
            questionId: 'q-departamento',
            systemField: 'farm.department',
            options: [{ optionId: 'opt-dep', text: 'Huila', metadataId: CAFE.cropId }],
          },
        ],
      }),
    );
    mockAll.mockResolvedValue([{ questionId: 'q-departamento', optionId: 'opt-dep' }]);

    const result = await extractCropsOffline(SURVEY_ID);

    expect(result).toEqual([]);
  });
});
