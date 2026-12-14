// Spec 104 (etapa C) — las campañas se retiraron. Solo queda la forma de la
// respuesta de «siguiente paso» que usa `planNextStepAfterCompletion` (spec 91),
// conservado junto con su prueba `e2e-091` (no figura en la lista de borrado).
export interface NextStepResponse {
  stepId?: string;
  order?: number;
  instrument?: { instrumentId: string; name: string; isActive: boolean };
  totalSteps?: number;
  completedCount?: number;
  nextStep?: null;
}
