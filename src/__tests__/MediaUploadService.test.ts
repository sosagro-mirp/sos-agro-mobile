/**
 * Unit tests for MediaUploadService, focused on the local-vs-real surveyId
 * distinction (see the block comment on processPendingForSurvey) and on
 * retryEntry actually linking a re-uploaded attachment to its response.
 */

// expo-file-system/legacy is already mapped (moduleNameMapper) to
// __mocks__/expo-file-system-legacy.ts; override the two methods this
// suite exercises in beforeEach below.
import * as FileSystem from 'expo-file-system/legacy';

jest.mock('../storage/mediaUploadQueueStorage', () => ({
  mediaUploadQueueStorage: {
    findUnenqueued: jest.fn().mockResolvedValue([]),
    enqueueIfAbsent: jest.fn(),
    dequeueNextPending: jest.fn(),
    markInFlight: jest.fn().mockResolvedValue(undefined),
    markUploaded: jest.fn().mockResolvedValue(undefined),
    markFailed: jest.fn().mockResolvedValue(undefined),
    getUploadedForSurvey: jest.fn().mockResolvedValue([]),
    resetToRetry: jest.fn().mockResolvedValue(undefined),
    resetInFlightToRetry: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../storage/surveyDraftStore', () => ({
  surveyDraftStore: {
    getBackendSurveyId: jest.fn(),
    // Spec 86 — dueño de la encuesta, para reintentar con su token.
    getOwnerUserId: jest.fn().mockResolvedValue(null),
  },
}));

jest.mock('../storage/secureStorage', () => ({
  secureStorage: { getTokenFor: jest.fn().mockResolvedValue(null) },
}));

jest.mock('../api/httpClient', () => {
  class NetworkError extends Error {}
  return {
    httpClient: { post: jest.fn(), patch: jest.fn() },
    NetworkError,
  };
});

jest.mock('../api/responses', () => ({
  createResponse: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../store/useSyncStatusStore', () => ({
  useSyncStatusStore: {
    getState: jest.fn().mockReturnValue({
      setUploadingMediaId: jest.fn(),
      refreshPendingMediaCount: jest.fn().mockResolvedValue(undefined),
    }),
  },
}));

jest.mock('../lib/sentry', () => ({
  captureError: jest.fn(),
}));

import { MediaUploadService } from '../sync/MediaUploadService';
import { mediaUploadQueueStorage } from '../storage/mediaUploadQueueStorage';
import { surveyDraftStore } from '../storage/surveyDraftStore';
import { httpClient } from '../api/httpClient';
import { createResponse } from '../api/responses';
import { AuthRequiredError } from '../api/httpErrors';
import { secureStorage } from '../storage/secureStorage';

const mockDequeueNextPending = mediaUploadQueueStorage.dequeueNextPending as jest.Mock;
const mockGetUploadedForSurvey = mediaUploadQueueStorage.getUploadedForSurvey as jest.Mock;
const mockResetToRetry = mediaUploadQueueStorage.resetToRetry as jest.Mock;
const mockGetBackendSurveyId = surveyDraftStore.getBackendSurveyId as jest.Mock;
const mockHttpPost = httpClient.post as jest.Mock;
const mockHttpPatch = httpClient.patch as jest.Mock;
const mockCreateResponse = createResponse as jest.Mock;

const LOCAL_SURVEY_ID = 'local_survey_abc';
const REAL_SURVEY_ID = 'real-survey-uuid';

function pendingEntry(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'media-1',
    surveyId: LOCAL_SURVEY_ID,
    questionId: 'q1',
    localPath: 'file:///photo.jpg',
    mimeType: 'image/jpeg',
    fileSizeBytes: 1234,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (FileSystem.getInfoAsync as jest.Mock).mockResolvedValue({ exists: true, size: 1234 });
  (FileSystem.uploadAsync as jest.Mock).mockResolvedValue({ status: 200, body: '' });
  mockHttpPost.mockResolvedValue({
    attachmentId: 'attach-1',
    presignedUrl: 'https://r2.example/put',
  });
  mockHttpPatch.mockResolvedValue({ attachmentId: 'attach-1', publicUrl: 'https://cdn/attach-1' });
});

describe('MediaUploadService.processPendingForSurvey', () => {
  it('requests the presigned URL with the real surveyId, not the local one', async () => {
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValueOnce(null);
    mockGetUploadedForSurvey.mockResolvedValue([
      { questionId: 'q1', attachmentId: 'attach-1' },
    ]);

    const result = await MediaUploadService.processPendingForSurvey(
      LOCAL_SURVEY_ID,
      REAL_SURVEY_ID,
    );

    expect(mockHttpPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ surveyId: REAL_SURVEY_ID }),
    );
    // Local-keyed lookups still use the local id.
    expect(mockDequeueNextPending).toHaveBeenCalledWith(LOCAL_SURVEY_ID);
    expect(result).toEqual({ q1: 'attach-1' });
  });
});

describe('MediaUploadService.retryEntry', () => {
  it('re-uploads and links the response via createResponse (single, not batch)', async () => {
    mockGetBackendSurveyId.mockResolvedValue(REAL_SURVEY_ID);
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValueOnce(null);
    mockGetUploadedForSurvey.mockResolvedValue([
      { questionId: 'q1', attachmentId: 'attach-1' },
    ]);

    await MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID);

    expect(mockResetToRetry).toHaveBeenCalledWith('media-1');
    // Must be the single-response endpoint: /responses/batch is idempotent
    // per survey and would silently no-op here, since the target survey
    // already has responses by the time anything can be retried.
    expect(mockCreateResponse).toHaveBeenCalledWith({
      surveyId: REAL_SURVEY_ID,
      questionId: 'q1',
      attachmentId: 'attach-1',
    });
  });

  it('throws instead of retrying when the backend surveyId was never persisted', async () => {
    mockGetBackendSurveyId.mockResolvedValue(null);

    await expect(
      MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID),
    ).rejects.toThrow();

    expect(mockResetToRetry).not.toHaveBeenCalled();
  });

  it('does not call createResponse when the re-upload fails again', async () => {
    mockGetBackendSurveyId.mockResolvedValue(REAL_SURVEY_ID);
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValueOnce(null);
    mockGetUploadedForSurvey.mockResolvedValue([]); // nothing confirmed uploaded
    mockHttpPost.mockRejectedValue(Object.assign(new Error('boom'), { status: 400 }));

    await MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID);

    expect(mockCreateResponse).not.toHaveBeenCalled();
  });
});


// ─── Spec 86 (M4/M5): dueño del token y 401 ───────────────────────────────────

describe('MediaUploadService — token del dueño y 401 (spec 86)', () => {
  it('retryEntry envía el reintento y el createResponse con el token del DUEÑO de la encuesta', async () => {
    (surveyDraftStore.getOwnerUserId as jest.Mock).mockResolvedValueOnce('user-a');
    (secureStorage.getTokenFor as jest.Mock).mockResolvedValueOnce('token-of-a');
    mockGetBackendSurveyId.mockResolvedValue(REAL_SURVEY_ID);
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValueOnce(null);
    mockGetUploadedForSurvey.mockResolvedValue([{ questionId: 'q1', attachmentId: 'attach-1' }]);
    mockHttpPost.mockResolvedValue({ attachmentId: 'attach-1', presignedUrl: 'https://r2.test/put' });

    await MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID);

    expect(mockHttpPost.mock.calls[0][2]).toEqual({ authToken: 'token-of-a' });
    expect(mockCreateResponse).toHaveBeenCalledWith(
      { surveyId: REAL_SURVEY_ID, questionId: 'q1', attachmentId: 'attach-1' },
      { authToken: 'token-of-a' },
    );
  });

  it('un 401 se propaga y NO marca el adjunto como fallido (vuelve a pendiente)', async () => {
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValue(null);
    mockHttpPost.mockRejectedValue(
      new AuthRequiredError({ kind: 'expired', token: 't', serverDateMs: Date.now() }),
    );

    await expect(
      MediaUploadService.processPendingForSurvey(LOCAL_SURVEY_ID, REAL_SURVEY_ID),
    ).rejects.toBeInstanceOf(AuthRequiredError);

    expect(mediaUploadQueueStorage.markFailed).not.toHaveBeenCalled();
    expect(mediaUploadQueueStorage.resetInFlightToRetry).toHaveBeenCalled();
  });
});


// ─── Spec 119 (D8): respuestas del individual endurecido ──────────────────────
//
// `spec/119_integridad_escritura_respuestas.md`. NACEN EN ROJO: hoy retryEntry
// deja pasar cualquier error de createResponse tal cual (el 409 sale como
// fallo y los 404/400 muestran el mensaje crudo del backend en el snackbar).

describe('MediaUploadService.retryEntry — spec 119', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ServerError } = require('../api/httpErrors') as typeof import('../api/httpErrors');

  const arrangeUploaded = () => {
    mockGetBackendSurveyId.mockResolvedValue(REAL_SURVEY_ID);
    mockDequeueNextPending.mockResolvedValueOnce(pendingEntry()).mockResolvedValueOnce(null);
    mockGetUploadedForSurvey.mockResolvedValue([{ questionId: 'q1', attachmentId: 'attach-1' }]);
  };

  it('C17 — un 409 RESPONSE_ALREADY_EXISTS cuenta como éxito', async () => {
    arrangeUploaded();
    mockCreateResponse.mockRejectedValueOnce(
      new ServerError(409, 'Response already exists', {
        statusCode: 409,
        code: 'RESPONSE_ALREADY_EXISTS',
      }),
    );

    await expect(
      MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID),
    ).resolves.toBeUndefined();
  });

  it.each([
    [404, undefined, 'Survey not found'],
    [400, 'ATTACHMENT_MISMATCH', 'Attachment does not belong to this survey and question'],
    [400, 'ATTACHMENT_ALREADY_LINKED', 'Attachment already linked to another response'],
    [400, 'QUESTION_NOT_IN_SURVEY', 'Question not in survey'],
    [400, 'PUBLIC_SURVEY_NOT_WRITABLE', 'Public survey'],
  ])(
    'C18 — un %i %s se traduce a un mensaje en español, sin ids ni el texto del backend',
    async (status, code, backendMessage) => {
      arrangeUploaded();
      mockCreateResponse.mockRejectedValueOnce(
        new ServerError(status, backendMessage, { statusCode: status, message: backendMessage, code }),
      );

      const error = await MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error!.message).not.toBe(backendMessage);
      expect(error!.message).not.toMatch(/attach-1|real-survey-uuid|local_survey_/);
      // En español: nombra la encuesta, el adjunto, la pregunta o el encuestador.
      expect(error!.message).toMatch(/encuesta|adjunto|pregunta|encuestador/i);
    },
  );

  it('un 401 del POST de la respuesta se relanza sin traducir', async () => {
    arrangeUploaded();
    const authError = new AuthRequiredError({ kind: 'expired', token: 't', serverDateMs: Date.now() });
    mockCreateResponse.mockRejectedValueOnce(authError);

    await expect(
      MediaUploadService.retryEntry('media-1', 'q1', LOCAL_SURVEY_ID),
    ).rejects.toBe(authError);
  });
});
