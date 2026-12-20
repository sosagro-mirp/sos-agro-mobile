/**
 * Spec 122 — Calidad de captura numérica en el móvil (C22, C23 y C24).
 * `spec/122_calidad_captura_numericos.md`. NACE EN ROJO.
 *
 * `../lib/numericRange`, `answerProblem` (en `isAnswerConsistent`) y la migración
 * `m0016` no existen hasta la Fase 5. Se cargan dentro de cada caso, para que cada
 * uno falle por separado.
 *
 * Contrato que define esta prueba (sección «Contrato» del spec):
 *   - `numericRange.ts`: classifyNumericValue, validateNumericRange, rangeForAnswer,
 *     describeRange — los mismos nombres y casos que en el frontend.
 *   - `isAnswerConsistent.ts`: `answerProblem(question, answer)`; `isAnswerAcceptable`
 *     suma el rango; `isAnswerConsistent` NO cambia (decide qué se omite del envío).
 *   - `m0016`: `responses.dont_know` y `responses.range_confirmed`, enteros nulos;
 *     Drizzle: `responses.dontKnow` y `responses.rangeConfirmed` (modo boolean).
 *   - «No sabe» en `buildReadOnlyAnswers` y `groupRemoteResponses`, y cuenta como
 *     respondida en `buildLocalFinishedSurveys`.
 *
 * Como en `e2e-103-migration0015.test.ts`, la migración y el almacén de borradores
 * corren sobre una SQLite real en memoria (`node:sqlite`). La interfaz se verifica
 * en `docs/testing/test-122-calidad-captura-numericos.md`.
 *
 * La coma decimal se corrige aparte (rama `bug/`, `parseDecimalInput`): fuera de aquí.
 */

interface NodeSqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Record<string, unknown>[];
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): unknown;
  };
  close(): void;
}

let mockDb: unknown;
jest.mock('../storage/db/db', () => ({
  get db() {
    return mockDb;
  },
}));

import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { buildLocalFinishedSurveys } from '../lib/buildLocalFinishedSurveys';
import { buildReadOnlyAnswers } from '../lib/buildReadOnlyAnswers';
import { buildResponsesPayload } from '../lib/buildResponsesPayload';
import { flattenSections } from '../lib/flattenSections';
import { groupRemoteResponses } from '../lib/groupRemoteResponses';
import * as consistency from '../lib/isAnswerConsistent';
import migrations from '../storage/db/migrations';
import * as schema from '../storage/db/schema';
import { surveyDraftStore } from '../storage/surveyDraftStore';
import type {
  InstrumentDraftAnswer,
  InstrumentQuestion,
  InstrumentResponse,
  InstrumentSection,
  RemoteSurveyResponseRow,
} from '../types';

// ─── Tipos que agrega el spec ────────────────────────────────────────────────

interface NumericRange {
  hardMin: number | null;
  hardMax: number | null;
  softMin: number | null;
  softMax: number | null;
}
type Answer = InstrumentDraftAnswer & { dontKnow?: boolean; rangeConfirmed?: boolean };
type Question = Omit<InstrumentQuestion, 'options'> & {
  numericRange?: NumericRange | null;
  allowDontKnow?: boolean;
  options: (InstrumentQuestion['options'][number] & { numericRange?: NumericRange | null })[];
};
interface RangeModule {
  classifyNumericValue(value: number, range: NumericRange | null): string;
  validateNumericRange(range: NumericRange): string | null;
  rangeForAnswer(question: Question, answer?: Answer): NumericRange | null;
}
const rangeModule = (): RangeModule => {
  const path = '../lib/numericRange';
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path) as RangeModule;
};
const answerProblem = (question: Question, answer?: Answer): string | null => {
  const fn = (consistency as unknown as Record<string, unknown>).answerProblem;
  if (typeof fn !== 'function') throw new Error('Spec 122 — answerProblem todavía no existe');
  return (fn as (q: Question, a?: Answer) => string | null)(question, answer);
};

// ─── Datos ───────────────────────────────────────────────────────────────────

const r = (
  hardMin: number | null,
  hardMax: number | null,
  softMin: number | null,
  softMax: number | null,
): NumericRange => ({ hardMin, hardMax, softMin, softMax });
const PH = r(2, 12, 4, 8);
const KG = r(0, 8000, 300, 4000);
const CARGAS = r(0, 64, 2.4, 32);

const ph = (over: Partial<Question> = {}): Question => ({
  questionId: 'ph',
  text: 'pH del suelo',
  isRequired: false,
  order: 1,
  type: { typeId: 't-num', name: 'numeric' },
  options: [],
  numericRange: PH,
  allowDontKnow: true,
  ...over,
});
const rend = (over: Partial<Question> = {}): Question => ({
  questionId: 'rend',
  text: 'Rendimiento de café',
  isRequired: false,
  order: 2,
  type: { typeId: 't-unit', name: 'numeric_with_unit' },
  options: [
    { optionId: 'u-kg', text: 'kg/ha/año', value: null, numericRange: KG },
    { optionId: 'u-cargas', text: 'cargas/ha/año', value: null, numericRange: CARGAS },
  ],
  numericRange: null,
  allowDontKnow: true,
  ...over,
});
const a = (questionId: string, over: Partial<Answer> = {}): Answer => ({ questionId, ...over });
const sections = (...questions: Question[]): InstrumentSection[] => [
  { sectionId: 's', name: 'Finca', order: 1, questions },
];
const payload = (answers: Record<string, Answer>, questions = [ph(), rend()]) =>
  buildResponsesPayload('survey-1', flattenSections(sections(...questions)), answers);

// ─── SQLite real en memoria ──────────────────────────────────────────────────

const m = migrations as unknown as {
  journal: { entries: { idx: number; tag: string }[] };
  migrations: Record<string, string>;
};
function openMemoryDb(): NodeSqlite {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => NodeSqlite };
  return new DatabaseSync(':memory:');
}
function runMigration(db: NodeSqlite, tag: string) {
  const sql = m.migrations[tag];
  if (!sql) throw new Error(`Spec 122 — falta la migración ${tag}`);
  for (const statement of sql.split('--> statement-breakpoint')) {
    if (statement.trim()) db.exec(statement);
  }
}
function migrate(db: NodeSqlite, lastIdx = Infinity) {
  for (const entry of [...m.journal.entries].sort((x, y) => x.idx - y.idx)) {
    if (entry.idx <= lastIdx) runMigration(db, entry.tag);
  }
}
/** Drizzle real sobre `node:sqlite`, para probar el almacén sin simular consultas. */
function drizzleOver(db: NodeSqlite) {
  return drizzle(
    async (sql, params, method) => {
      const statement = db.prepare(sql);
      if (method === 'run') {
        statement.run(...params);
        return { rows: [] };
      }
      if (method === 'get') {
        const row = statement.get(...params);
        return { rows: (row ? Object.values(row) : undefined) as unknown as unknown[] };
      }
      return { rows: statement.all(...params).map((row) => Object.values(row)) };
    },
    { schema },
  );
}

// ═══ C22 — reglas de captura sin conexión ════════════════════════════════════

describe('C22 — rangos', () => {
  it('C22 — classifyNumericValue: límites inclusivos y opcionales', () => {
    const { classifyNumericValue } = rangeModule();
    const cases: [number, NumericRange | null, string][] = [
      [1.99, PH, 'impossible'],
      [2, PH, 'unusual'],
      [3.99, PH, 'unusual'],
      [4, PH, 'ok'],
      [8, PH, 'ok'],
      [8.01, PH, 'unusual'],
      [12, PH, 'unusual'],
      [12.01, PH, 'impossible'],
      [0, KG, 'unusual'],
      [-1, KG, 'impossible'],
      [0, r(null, 10, null, null), 'ok'],
      [11, r(null, 10, null, null), 'impossible'],
      [3, r(null, null, 4, null), 'unusual'],
      [1e9, null, 'ok'],
    ];
    for (const [value, range, expected] of cases) {
      expect([value, classifyNumericValue(value, range)]).toEqual([value, expected]);
    }
  });

  it('C22 — usa el rango de la unidad elegida', () => {
    const { rangeForAnswer } = rangeModule();
    expect(rangeForAnswer(ph(), a('ph', { numericValue: 5 }))).toEqual(PH);
    expect(rangeForAnswer(rend(), a('rend', { optionId: 'u-cargas' }))).toEqual(CARGAS);
    expect(rangeForAnswer(rend(), a('rend'))).toBeNull();
  });

  it('C22 — imposible bloquea, aunque llegue confirmado', () => {
    const answer = a('ph', { numericValue: 0, rangeConfirmed: true });
    expect(consistency.isAnswerAcceptable(ph(), answer)).toBe(false);
    expect(answerProblem(ph(), answer)).toBe('impossible');
  });

  it('C22 — inusual pide confirmación y, confirmado, continúa', () => {
    const answer = a('rend', { numericValue: 20, optionId: 'u-kg' });
    expect(consistency.isAnswerAcceptable(rend(), answer)).toBe(false);
    expect(answerProblem(rend(), answer)).toBe('unusual');
    expect(answerProblem(rend(), { ...answer, rangeConfirmed: true })).toBeNull();
    expect(answerProblem(rend(), { ...answer, optionId: 'u-cargas' })).toBeNull();
  });

  it('C22 — par incompleto y obligatoria vacía, con su causa', () => {
    expect(answerProblem(rend(), a('rend', { numericValue: 5 }))).toBe('missing_unit');
    expect(answerProblem(rend(), a('rend', { optionId: 'u-kg' }))).toBe('missing_number');
    expect(answerProblem(rend({ isRequired: true }))).toBe('required');
    expect(answerProblem(rend())).toBeNull();
  });
});

describe('C22 — «No sabe»', () => {
  it('C22 — cuenta como respondida en una obligatoria', () => {
    for (const question of [ph({ isRequired: true }), rend({ isRequired: true })]) {
      const answer = a(question.questionId, { dontKnow: true });
      expect(consistency.isAnswerAcceptable(question, answer)).toBe(true);
      expect(answerProblem(question, answer)).toBeNull();
    }
  });

  it('C22 — el envío lleva solo dontKnow, y rangeConfirmed solo si se confirmó', () => {
    expect(payload({ ph: a('ph', { dontKnow: true }), rend: a('rend', { dontKnow: true }) })).toEqual([
      { surveyId: 'survey-1', questionId: 'ph', dontKnow: true },
      { surveyId: 'survey-1', questionId: 'rend', dontKnow: true },
    ]);
    expect(
      payload({
        ph: a('ph', { numericValue: 9, rangeConfirmed: true }),
        rend: a('rend', { numericValue: 1500, optionId: 'u-kg', rangeConfirmed: false }),
      }),
    ).toEqual([
      { surveyId: 'survey-1', questionId: 'ph', numericValue: 9, rangeConfirmed: true },
      { surveyId: 'survey-1', questionId: 'rend', numericValue: 1500, optionId: 'u-kg' },
    ]);
  });

  it('C22 — se lee «No sabe» en la copia local y en la del servidor', () => {
    const local = buildReadOnlyAnswers(sections(ph(), rend()), {
      ph: a('ph', { dontKnow: true }),
    });
    expect(local[0].rows.map((row) => row.displayValue)).toEqual(['No sabe', 'Sin respuesta']);

    const remote = groupRemoteResponses([
      {
        responseId: 'r1',
        questionId: 'ph',
        questionText: 'pH del suelo',
        questionType: 'numeric',
        sectionId: 's',
        sectionTitle: 'Finca',
        sectionOrder: 1,
        textValue: null,
        numericValue: null,
        booleanValue: null,
        optionText: null,
        hasAttachment: false,
        dontKnow: true,
      } as RemoteSurveyResponseRow,
    ]);
    expect(remote[0].rows[0].displayValue).toBe('No sabe');
  });

  it('C22 — suma en el conteo de respuestas de «Realizadas»', () => {
    const [survey] = buildLocalFinishedSurveys('u', {
      surveys: [
        {
          id: 'sv',
          instrumentId: 'i',
          campaignSessionId: null,
          farmerId: null,
          status: 'completed',
          backendSurveyId: null,
          ownerUserId: 'u',
          createdAt: new Date(0),
        },
      ],
      answersBySurvey: new Map([
        ['sv', { ph: a('ph', { dontKnow: true }), rend: a('rend', { numericValue: 1, optionId: 'u-kg' }) }],
      ]),
      farmers: new Map(),
      sessionFarmerIds: new Map(),
      instruments: new Map([
        ['i', { instrumentId: 'i', name: 'I', sections: sections(ph(), rend()) } as InstrumentResponse],
      ]),
      failedSurveyIds: new Set(),
    });
    expect(survey.responseCount).toBe(2);
  });
});

describe('C22 — el borrador sobrevive a cerrar la app', () => {
  let db: NodeSqlite;
  beforeEach(() => {
    db = openMemoryDb();
    migrate(db);
    mockDb = drizzleOver(db);
    db.prepare(
      "INSERT INTO surveys (id, instrument_id, status, created_at, updated_at) VALUES ('sv', 'i', 'draft', 1, 1)",
    ).run();
  });
  afterEach(() => db.close());

  it('C22 — el arnés guarda y recupera un número (control)', async () => {
    await surveyDraftStore.saveAnswer('sv', 'ph', a('ph', { numericValue: 6.5 }));
    expect((await surveyDraftStore.loadDraft('sv'))!.answers.ph.numericValue).toBe(6.5);
  });

  it('C22 — recupera «No sabe» y la confirmación', async () => {
    await surveyDraftStore.saveAnswer('sv', 'ph', a('ph', { dontKnow: true }));
    await surveyDraftStore.saveAnswer(
      'sv',
      'rend',
      a('rend', { numericValue: 20, optionId: 'u-kg', rangeConfirmed: true }),
    );
    const { answers } = (await surveyDraftStore.loadDraft('sv'))!;
    expect(answers.ph).toMatchObject({ dontKnow: true });
    expect(answers.ph.numericValue).toBeUndefined();
    expect(answers.rend).toMatchObject({ numericValue: 20, optionId: 'u-kg', rangeConfirmed: true });
  });

  it('C22 — desmarcar «No sabe» o cambiar el valor borra lo guardado', async () => {
    await surveyDraftStore.saveAnswer('sv', 'ph', a('ph', { dontKnow: true }));
    expect((await surveyDraftStore.loadDraft('sv'))!.answers.ph).toMatchObject({ dontKnow: true });
    await surveyDraftStore.saveAnswer('sv', 'ph', a('ph', { numericValue: 6 }));
    const { ph: saved } = (await surveyDraftStore.loadDraft('sv'))!.answers as Record<string, Answer>;
    expect(saved.numericValue).toBe(6);
    expect(saved.dontKnow).toBeFalsy();
    expect(saved.rangeConfirmed).toBeFalsy();
  });
});

// ═══ C23 — nada se pierde al sincronizar ═════════════════════════════════════

describe('C23 — una encuesta terminada antes de actualizar se envía completa', () => {
  it('C23 — los valores fuera de rango viajan, con el instrumento ya actualizado', () => {
    const answers = {
      ph: a('ph', { numericValue: 0 }),
      rend: a('rend', { numericValue: 800, optionId: 'u-cargas' }),
    };
    expect(payload(answers)).toEqual([
      { surveyId: 'survey-1', questionId: 'ph', numericValue: 0 },
      { surveyId: 'survey-1', questionId: 'rend', numericValue: 800, optionId: 'u-cargas' },
    ]);
    // Aunque la pantalla sí los bloquearía: la regla de captura no decide el envío.
    expect(consistency.isAnswerConsistent(ph(), answers.ph)).toBe(true);
    expect(answerProblem(ph(), answers.ph)).toBe('impossible');
  });
});

// ═══ C24 — migración y caché vieja ═══════════════════════════════════════════

describe('C24 — m0016', () => {
  it('C24 — está en el journal, solo agrega columnas y no abre transacciones', () => {
    expect(m.journal.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ idx: 16, tag: 'm0016' })]),
    );
    expect(m.migrations.m0016).toMatch(/ALTER TABLE `?responses`? ADD/i);
    expect(m.migrations.m0016).not.toMatch(/\bDROP\b|\bDELETE\b|\bBEGIN\b|\bCOMMIT\b/i);
  });

  it('C24 — conserva las respuestas locales previas', () => {
    const db = openMemoryDb();
    try {
      migrate(db, 15);
      db.exec(
        "INSERT INTO surveys (id, instrument_id, status, created_at, updated_at) VALUES ('old', 'i', 'completed', 1, 2)",
      );
      db.exec(
        "INSERT INTO responses (id, survey_id, question_id, option_id, numeric_value) VALUES ('old:rend', 'old', 'rend', 'u-cargas', 800)",
      );
      runMigration(db, 'm0016');
      expect(db.prepare('SELECT * FROM responses').all()).toEqual([
        expect.objectContaining({
          id: 'old:rend',
          option_id: 'u-cargas',
          numeric_value: 800,
          dont_know: null,
          range_confirmed: null,
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it('C24 — el esquema de Drizzle declara las columnas', () => {
    const columns = schema.responses as unknown as Record<string, { name?: string } | undefined>;
    expect(columns.dontKnow?.name).toBe('dont_know');
    expect(columns.rangeConfirmed?.name).toBe('range_confirmed');
  });
});

describe('C24 — instrumento en caché sin los campos nuevos', () => {
  it('C24 — no valida rangos', () => {
    const old = ph({ numericRange: undefined, allowDontKnow: undefined });
    expect(answerProblem(old, a('ph', { numericValue: -5000 }))).toBeNull();
    expect(rangeModule().rangeForAnswer(old, a('ph', { numericValue: 1 }))).toBeNull();
  });
});

// ═══ C26 — valor leído bajo el campo (D23) ═══════════════════════════════════

describe('C26 — valor leído', () => {
  const hint = (text: string): string | null => {
    const path = '../lib/interpretedValue';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path) as { interpretedValueHint(t: string): string | null };
    return mod.interpretedValueHint(text);
  };

  it('C26 — con separador muestra lo que se guardará, sin separador de miles', () => {
    const cases: [string, string][] = [
      ['1.500', 'Se guardará: 1,5'],
      ['1,500', 'Se guardará: 1,5'],
      ['800.000', 'Se guardará: 800'],
      ['6,5', 'Se guardará: 6,5'],
      ['1.500,25', 'Se guardará: 1500,25'],
      ['1.234.567', 'Se guardará: 1234567'],
      ['6 5', 'Se guardará: 65'],
      ['-0,5', 'Se guardará: -0,5'],
    ];
    for (const [text, expected] of cases) {
      expect([text, hint(text)]).toEqual([text, expected]);
    }
  });

  it('C26 — vacío, signo solo o solo dígitos no muestran nada', () => {
    for (const text of ['', ' ', '-', '1500', '-3', '0']) {
      expect([text, hint(text)]).toEqual([text, null]);
    }
  });

  it('C26 — un texto ilegible avisa en vez de perderse en silencio', () => {
    for (const text of ['6,,5', '1.2.3', '12a']) {
      expect([text, hint(text)]).toEqual([text, 'No se reconoce el número']);
    }
  });

  it('C26 — los dos campos numéricos usan el aviso', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { readFileSync } = require('node:fs') as { readFileSync(p: string, e: string): string };
    for (const name of ['NumericInput', 'NumericWithUnitInput']) {
      const source = readFileSync(`${__dirname}/../components/inputs/${name}.tsx`, 'utf8');
      expect([name, source.includes('interpretedValueHint(')]).toEqual([name, true]);
    }
  });
});
