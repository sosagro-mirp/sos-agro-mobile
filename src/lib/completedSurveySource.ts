/**
 * Spec 118 (D13) — de dónde sale el detalle de una encuesta realizada.
 *
 * Hasta el spec 92 el detalle prefería la copia local y solo iba al servidor si
 * no la había. Si el equipo corrigió una respuesta desde el panel, la copia local
 * conserva el valor viejo: con conexión y `correctionRevision > 0` se muestra el
 * servidor y se marcan las preguntas corregidas. Sin conexión, la copia local sin
 * marcas. Funciones puras: no tocan red ni almacenamiento.
 */

export const CORRECTED_BY_TEAM_LABEL = "Corregida por el equipo";

export interface SourceRow {
  questionId: string;
  questionText: string;
  displayValue: string;
}

export interface SourceSection {
  sectionId: string;
  title: string;
  rows: SourceRow[];
}

export interface RemoteCompletedDetail {
  correctionRevision: number;
  correctedQuestionIds: string[];
  sections: SourceSection[];
}

export interface ChosenRow extends SourceRow {
  corrected: boolean;
}

export interface ChosenSection {
  sectionId: string;
  title: string;
  rows: ChosenRow[];
}

export type CompletedSurveySource = { source: "local" | "remote"; sections: ChosenSection[] } | { source: "unavailable" };

/** ¿La pantalla debe pedir el servidor aunque tenga copia local? */
export function needsRemoteForCorrections(input: { hasRemoteId: boolean; isOnline: boolean }): boolean {
  return input.hasRemoteId && input.isOnline;
}

function mark(sections: SourceSection[], correctedQuestionIds: ReadonlySet<string>): ChosenSection[] {
  return sections.map((section) => ({
    sectionId: section.sectionId,
    title: section.title,
    rows: section.rows.map((row) => ({ ...row, corrected: correctedQuestionIds.has(row.questionId) })),
  }));
}

export function chooseCompletedSurveySource(input: {
  local: SourceSection[] | null;
  remote: RemoteCompletedDetail | null;
  isOnline: boolean;
}): CompletedSurveySource {
  const { local, remote, isOnline } = input;
  // Sin conexión no hay marcas ni servidor, aunque se hubiera alcanzado a leerlo.
  const usableRemote = isOnline ? remote : null;

  if (usableRemote && (usableRemote.correctionRevision > 0 || !local)) {
    return {
      source: "remote",
      sections: mark(usableRemote.sections, new Set(usableRemote.correctedQuestionIds)),
    };
  }
  if (local) return { source: "local", sections: mark(local, new Set()) };
  return { source: "unavailable" };
}
