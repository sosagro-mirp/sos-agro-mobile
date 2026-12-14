import { httpClient, type RequestOptions } from "./httpClient";
import { endpoints } from "./endpoints";
import type {
  MySurveysPage,
  RemoteSurveyResponseRow,
  SurveyExtractionView,
  SurveyResponse,
  SurveyResponsesBody,
} from "../types";

export interface CreateSurveyPayload {
  instrumentIds: string[];
  farmerId?: string;
  actorTypeId?: string;
  departmentId?: string;
  townId?: string;
  vereda?: string;
  cropId?: string;
  // Spec 104 (etapa C) — `campaignSessionId` y `stepOrder` ya no se envían: el
  // backend responde 400 si llegan.
  // Spec 70, Fase 9 — id local del borrador (`local_survey_<uuid>`,
  // generateLocalId.ts). Reenviarlo en un reintento hace que el backend
  // devuelva la encuesta ya creada en vez de duplicarla.
  clientSurveyId?: string;
  // Spec 96 — id provisional del productor (`local_farmer_<uuid>`): el backend
  // lo ancla al productor real al extraer (`farmer_client_aliases`, spec 95).
  clientFarmerId?: string;
  // Spec 103 — anclas de finca y cultivo de finca del flujo por productor.
  farmId?: string;
  farmCropId?: string;
}

export const createSurvey = (payload: CreateSurveyPayload, opts?: RequestOptions) =>
  httpClient.post<SurveyResponse>(endpoints.surveys, payload, ...(opts ? [opts] : []));

// Spec 96 — resultado de la extracción hecha por el backend dentro del batch.
export const getSurveyExtraction = (surveyId: string, opts?: RequestOptions) =>
  httpClient.get<SurveyExtractionView>(endpoints.surveyExtraction(surveyId), ...(opts ? [opts] : []));

export const markSurveyAsSynced = (surveyId: string, opts?: RequestOptions) =>
  httpClient.patch<void>(endpoints.surveySync(surveyId), ...(opts ? [undefined, opts] as const : []));

// Spec 92 — historial de encuestas realizadas por el encuestador.
export interface GetMySurveysParams {
  page?: number;
  limit?: number;
  search?: string;
}

export const getMySurveys = (params: GetMySurveysParams = {}) => {
  const query = new URLSearchParams();
  if (params.page != null) query.set("page", String(params.page));
  if (params.limit != null) query.set("limit", String(params.limit));
  if (params.search) query.set("search", params.search);
  const queryString = query.toString();
  return httpClient.get<MySurveysPage>(
    queryString ? `${endpoints.surveysMine}?${queryString}` : endpoints.surveysMine,
  );
};

// El backend responde `{ surveyId, instrumentName, syncedAt, responses }`, no un
// arreglo; el hallazgo salió de la ronda manual TC-092-04.
export const getSurveyResponses = async (surveyId: string): Promise<RemoteSurveyResponseRow[]> => {
  const body = await httpClient.get<SurveyResponsesBody>(endpoints.surveyResponses(surveyId));
  return body.responses ?? [];
};

/** Respuestas con la revisión de correcciones (spec 118, D13). */
export const getSurveyResponsesDetail = async (
  surveyId: string,
): Promise<{ correctionRevision: number; rows: RemoteSurveyResponseRow[] }> => {
  const body = await httpClient.get<SurveyResponsesBody>(endpoints.surveyResponses(surveyId));
  return { correctionRevision: body.correctionRevision ?? 0, rows: body.responses ?? [] };
};
