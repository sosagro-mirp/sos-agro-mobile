/**
 * Spec 118 — Corrección de respuestas de encuestas ya sincronizadas (C17, D13).
 * `spec/118_correccion_respuestas_tras_sincronizar.md`. NACE EN ROJO: el módulo
 * `src/lib/completedSurveySource.ts` no existe hasta la Fase 7.
 *
 * El detalle de una encuesta realizada (`app/completed/[id].tsx`) hoy prefiere la
 * copia local y solo va al servidor si no la hay. Tras una corrección hecha por el
 * equipo en el panel, la copia local quedaría con el valor viejo: con conexión y
 * `correctionRevision > 0`, debe mostrarse el servidor y marcar las preguntas
 * corregidas con «Corregida por el equipo».
 *
 * Contrato que define esta prueba (copiado al spec):
 *
 *   interface SourceRow { questionId: string; questionText: string; displayValue: string }
 *   interface SourceSection { sectionId: string; title: string; rows: SourceRow[] }
 *   interface RemoteCompletedDetail {
 *     correctionRevision: number;
 *     correctedQuestionIds: string[];
 *     sections: SourceSection[];
 *   }
 *   interface ChosenRow extends SourceRow { corrected: boolean }
 *   interface ChosenSection { sectionId: string; title: string; rows: ChosenRow[] }
 *   type CompletedSurveySource =
 *     | { source: "local" | "remote"; sections: ChosenSection[] }
 *     | { source: "unavailable" };
 *
 *   needsRemoteForCorrections(input: { hasRemoteId: boolean; isOnline: boolean }): boolean
 *     // true → la pantalla pide el servidor aunque haya copia local
 *   chooseCompletedSurveySource(input: {
 *     local: SourceSection[] | null;
 *     remote: RemoteCompletedDetail | null;   // null: sin conexión, sin id o error
 *     isOnline: boolean;
 *   }): CompletedSurveySource
 *   CORRECTED_BY_TEAM_LABEL = "Corregida por el equipo"
 *
 * Reglas (D13):
 *  - remoto disponible, con conexión y `correctionRevision > 0` → remoto, con
 *    `corrected` en las preguntas de `correctedQuestionIds`;
 *  - si no, la copia local, sin marcas (sin conexión nunca hay marca);
 *  - sin copia local, el remoto (comportamiento actual), con sus marcas si las tiene;
 *  - sin nada → "unavailable".
 */
import {
  CORRECTED_BY_TEAM_LABEL,
  chooseCompletedSurveySource,
  needsRemoteForCorrections,
} from "../lib/completedSurveySource";

const section = (title: string, values: Record<string, string>) => ({
  sectionId: `sec-${title}`,
  title,
  rows: Object.entries(values).map(([questionId, displayValue]) => ({
    questionId,
    questionText: `Pregunta ${questionId}`,
    displayValue,
  })),
});

const LOCAL = [section("Finca", { q1: "1 ha", q2: "Café" })];
const REMOTE_SECTIONS = [section("Finca", { q1: "1.5 ha", q2: "Café" })];

const remote = (correctionRevision: number, correctedQuestionIds: string[] = []) => ({
  correctionRevision,
  correctedQuestionIds,
  sections: REMOTE_SECTIONS,
});

function rowsOf(result: ReturnType<typeof chooseCompletedSurveySource>) {
  if (result.source === "unavailable") throw new Error("se esperaba un detalle");
  return result.sections.flatMap((s) => s.rows);
}

describe("Spec 118 — fuente del detalle de una encuesta realizada (D13)", () => {
  it("la marca visible es «Corregida por el equipo»", () => {
    expect(CORRECTED_BY_TEAM_LABEL).toBe("Corregida por el equipo");
  });

  it("con conexión y una corrección, muestra el servidor y marca la pregunta corregida", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: remote(1, ["q1"]), isOnline: true });
    expect(result.source).toBe("remote");
    const rows = rowsOf(result);
    expect(rows.find((r) => r.questionId === "q1")).toMatchObject({ displayValue: "1.5 ha", corrected: true });
    expect(rows.find((r) => r.questionId === "q2")).toMatchObject({ displayValue: "Café", corrected: false });
  });

  it("sin corrección (revisión 0), conserva la copia local primero, sin marcas", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: remote(0), isOnline: true });
    expect(result.source).toBe("local");
    expect(rowsOf(result).every((r) => r.corrected === false)).toBe(true);
    expect(rowsOf(result).find((r) => r.questionId === "q1")?.displayValue).toBe("1 ha");
  });

  it("sin conexión, la copia local sin marcas aunque el servidor la tenga corregida", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: null, isOnline: false });
    expect(result.source).toBe("local");
    expect(rowsOf(result).every((r) => r.corrected === false)).toBe(true);
  });

  it("si el servidor falló (remote null) con conexión, cae a la copia local", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: null, isOnline: true });
    expect(result.source).toBe("local");
  });

  it("un remoto obtenido pero sin conexión al decidir no se usa para marcar", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: remote(2, ["q1"]), isOnline: false });
    expect(result.source).toBe("local");
    expect(rowsOf(result).every((r) => r.corrected === false)).toBe(true);
  });

  it("sin copia local, usa el servidor (comportamiento actual) con sus marcas", () => {
    const result = chooseCompletedSurveySource({ local: null, remote: remote(1, ["q1"]), isOnline: true });
    expect(result.source).toBe("remote");
    expect(rowsOf(result).find((r) => r.questionId === "q1")?.corrected).toBe(true);
  });

  it("sin copia local ni servidor, no hay detalle", () => {
    expect(chooseCompletedSurveySource({ local: null, remote: null, isOnline: false })).toEqual({
      source: "unavailable",
    });
  });

  it("una marca de una pregunta que no está en las secciones no rompe ni marca otras", () => {
    const result = chooseCompletedSurveySource({ local: LOCAL, remote: remote(1, ["q-desconocida"]), isOnline: true });
    expect(rowsOf(result).every((r) => r.corrected === false)).toBe(true);
  });

  it("no muta las secciones recibidas", () => {
    const localCopy = JSON.parse(JSON.stringify(LOCAL));
    const remoteInput = remote(1, ["q1"]);
    const remoteCopy = JSON.parse(JSON.stringify(remoteInput));
    chooseCompletedSurveySource({ local: LOCAL, remote: remoteInput, isOnline: true });
    expect(LOCAL).toEqual(localCopy);
    expect(remoteInput).toEqual(remoteCopy);
  });

  describe("needsRemoteForCorrections", () => {
    it("pide el servidor aunque haya copia local, si hay id del servidor y conexión", () => {
      expect(needsRemoteForCorrections({ hasRemoteId: true, isOnline: true })).toBe(true);
    });

    it.each([
      { hasRemoteId: false, isOnline: true },
      { hasRemoteId: true, isOnline: false },
      { hasRemoteId: false, isOnline: false },
    ])("no lo pide con %o", (input) => {
      expect(needsRemoteForCorrections(input)).toBe(false);
    });
  });
});
