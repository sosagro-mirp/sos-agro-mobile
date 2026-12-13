import { httpClient, type RequestOptions } from "./httpClient";
import { endpoints } from "./endpoints";
import type { CreateResponsePayload } from "../types";

export const submitResponsesBatch = (responses: CreateResponsePayload[], opts?: RequestOptions) =>
  httpClient.post<void>(endpoints.responsesBatch, responses, ...(opts ? [opts] : []));

// POST /api/responses (single) — only creates the answer of a question that
// has none yet in the survey (spec 119): an identical resend returns the
// existing row and any other prior answer is a 409 RESPONSE_ALREADY_EXISTS.
// Unlike submitResponsesBatch, it works on a survey that already has
// responses. Used to link a media attachment that syncs after the fact
// (see MediaUploadService.retryEntry).
export const createResponse = (response: CreateResponsePayload, opts?: RequestOptions) =>
  httpClient.post<void>(endpoints.responses, response, ...(opts ? [opts] : []));
