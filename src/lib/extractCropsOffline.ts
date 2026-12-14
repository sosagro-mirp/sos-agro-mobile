import { eq } from 'drizzle-orm';
import { db } from '../storage/db/db';
import { surveys, responses } from '../storage/db/schema';
import { instrumentCacheStorage } from '../storage/instrumentCache';
import { isCropListField } from './systemFieldKeys';
import type { CropSummary } from '../types';

/**
 * Cultivos del Registro (S_REG) leídos localmente, para uso sin conexión.
 *
 * Spec 104 (etapa C) — sin campañas el cultivo sale de la pregunta `farm.crops`
 * (antes `farm.mainCrop`): cada opción lleva su `cropId` en `metadataId` y su
 * nombre en `text`, igual que en el backend. Las preguntas Sí/No
 * `farm.hasCrop.<nombre>` del S2 heredado necesitaban el catálogo de cultivos de
 * la campaña (`availableCrops`) para resolverse por nombre; ya no hay de dónde
 * sacarlo sin conexión, así que se omiten (el backend las resuelve al sincronizar).
 */
export async function extractCropsOffline(s2SurveyId: string): Promise<CropSummary[]> {
  const surveyRow = await db
    .select({ instrumentId: surveys.instrumentId })
    .from(surveys)
    .where(eq(surveys.id, s2SurveyId))
    .get();

  if (!surveyRow) return [];

  const instrument = await instrumentCacheStorage.get(surveyRow.instrumentId);
  if (!instrument) return [];

  const systemFieldByQuestionId = new Map<string, string>();
  // Spec 84 — instrumento de Registro (S_REG): cultivo principal como
  // pregunta de selección única, con `metadataId` = cropId (igual que el
  // backend en `surveys.service.ts`).
  const optionMetadataById = new Map<string, string | null | undefined>();
  const optionTextById = new Map<string, string>();
  for (const section of instrument.sections) {
    for (const question of section.questions) {
      if (question.systemField) {
        systemFieldByQuestionId.set(question.questionId, question.systemField);
      }
      for (const option of question.options ?? []) {
        optionMetadataById.set(option.optionId, option.metadataId);
        optionTextById.set(option.optionId, option.text);
      }
    }
  }

  // `farm.crops` (antes `farm.mainCrop`) es una respuesta de opción (optionId).
  const optionResponses = await db
    .select({ questionId: responses.questionId, optionId: responses.optionId })
    .from(responses)
    .where(eq(responses.surveyId, s2SurveyId))
    .all();

  const mainCropResponses = optionResponses.filter(
    (r) => r.optionId && isCropListField(systemFieldByQuestionId.get(r.questionId)),
  );
  const own = new Map<string, CropSummary>();
  for (const r of mainCropResponses) {
    const cropId = optionMetadataById.get(r.optionId as string);
    const name = optionTextById.get(r.optionId as string);
    if (cropId && name) own.set(cropId, { cropId, name });
  }
  return Array.from(own.values());
}
