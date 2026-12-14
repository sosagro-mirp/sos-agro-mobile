// Spec 104 (DH8-4) — los borradores de campaña iniciados antes del retiro se
// dejan terminar. Etapa C: ya no existe el orquestador de campañas, así que
// todo borrador heredado se reanuda por el flujo por productor:
//   - con productor (del borrador o de su sesión) → anclado a él, y al terminar
//     vuelve a su ficha;
//   - sin productor → `unanchored`: se reanuda como cualquier borrador sin
//     contexto (un Registro, en modo registro; el resto, sin ancla) y al
//     sincronizar se envía sin sesión.
// La sesión nunca se envía al backend (400 desde la etapa C).
import { isAnchorComplete, type ApplyContext } from './surveyAnchor';

export type LegacyDraftResume =
  | {
      kind: 'anchored';
      instrumentId: string;
      surveyId: string;
      context: ApplyContext;
      returnTo: string;
    }
  | { kind: 'unanchored' };

export function resolveLegacyDraftResume(
  draft: {
    surveyId: string;
    instrumentId: string;
    campaignSessionId?: string | null;
    farmerId?: string | null;
    farmId?: string | null;
    farmCropId?: string | null;
  },
  session?: { farmerId?: string | null } | null,
): LegacyDraftResume | null {
  if (!draft.campaignSessionId) return null;
  const farmerId = draft.farmerId || session?.farmerId;
  if (!farmerId) return { kind: 'unanchored' };

  const context: ApplyContext = { farmerId };
  if (draft.farmId && isAnchorComplete({ farmId: draft.farmId, farmCropId: draft.farmCropId })) {
    context.farmId = draft.farmId;
    if (draft.farmCropId) context.farmCropId = draft.farmCropId;
  }
  return {
    kind: 'anchored',
    instrumentId: draft.instrumentId,
    surveyId: draft.surveyId,
    context,
    returnTo: `/productores/${farmerId}`,
  };
}
