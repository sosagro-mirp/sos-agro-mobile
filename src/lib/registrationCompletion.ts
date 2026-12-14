import { extractFarmerLocally, type LocalFarmerDraft } from './extractFarmerLocally';
import { extractCropsOffline } from './extractCropsOffline';
import { cacheFarmerIdentity } from './cacheFarmerIdentity';
import { surveyDraftStore } from '../storage/surveyDraftStore';
import { coverageCacheStorage } from '../storage/coverageCache';
import type { CropSummary } from '../types';

// Spec 103 (DM7) — cierre del Registro (S_REG) sin conexión para «Productores →
// Nuevo». Spec 104 (etapa C): sin campañas ya no hay consentimiento ni cultivos
// de sesión que aplicar.

export type RegistrationCompletionOutcome =
  | { kind: 'resolved'; farmerId: string; farmerName: string; isProvisional: boolean; crops: CropSummary[]; draft: LocalFarmerDraft }
  | {
      kind: 'collision';
      documentId: string;
      submittedName: string;
      existingFarmerName: string;
      localDraft: LocalFarmerDraft;
    }
  | { kind: 'pending' };

/** Confirma la identidad provisional de una colisión resuelta como «registrar aparte». */
export async function confirmLocalFarmer(
  draft: LocalFarmerDraft,
  registroSurveyId: string,
): Promise<{ farmerId: string; farmerName: string; isProvisional: boolean; crops: CropSummary[] }> {
  await cacheFarmerIdentity({
    farmerId: draft.farmerId,
    name: draft.name,
    documentId: draft.documentId,
    phone: draft.phone,
    farmName: draft.farmName,
  });
  // Spec 96 — el borrador guarda su id provisional para enviarlo como `clientFarmerId`.
  if (draft.isProvisional) {
    await surveyDraftStore.setFarmerId(registroSurveyId, draft.farmerId);
    await coverageCacheStorage.addProvisional({
      farmerId: draft.farmerId,
      name: draft.name,
      documentId: draft.documentId,
    });
  }
  const crops = await extractCropsOffline(registroSurveyId);
  return { farmerId: draft.farmerId, farmerName: draft.name, isProvisional: draft.isProvisional, crops };
}

export async function completeRegistrationOffline(params: {
  registroSurveyId: string;
}): Promise<RegistrationCompletionOutcome> {
  const draft = await extractFarmerLocally(params.registroSurveyId);
  if (!draft) return { kind: 'pending' };

  if (draft.collision) {
    return {
      kind: 'collision',
      documentId: draft.collision.documentId,
      submittedName: draft.collision.submittedName,
      existingFarmerName: draft.collision.existingName,
      localDraft: draft,
    };
  }

  const resolved = await confirmLocalFarmer(draft, params.registroSurveyId);
  return { kind: 'resolved', draft, ...resolved };
}
