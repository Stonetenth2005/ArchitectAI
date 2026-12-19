import type { NextFunction, Request, Response } from "express";
import type { ZodError } from "zod";
import { generatePlanSchema, improvePlanSchema } from "../schemas/improvement.schema.js";
import {
  clarifyPlanSchema,
  extractFromAudioSchema,
  planVersionParamSchema,
  sessionIdParamSchema,
} from "../schemas/plan.schema.js";
import { GEMINI_ERROR_RESPONSES, GeminiExtractionError, NoSpeechError } from "../services/gemini.service.js";
import {
  clarifySession,
  getSession,
  listSessions,
  SessionNotFoundError,
  startSessionFromAudio,
} from "../services/plan.service.js";
import { generatePlan, getPlanVersion, improvePlan, PlanStateError } from "../services/planner.service.js";

function sendValidationError(res: Response, error: ZodError): void {
  res.status(400).json({
    success: false,
    source: "request",
    message: "Validation failed",
    errors: error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  });
}

/**
 * Maps known failures to 400 / 404 / 409 / 422 / 429 / 502 / 503 / 504; anything else goes to the
 * central error handler.
 *
 * Every error response says where the problem lies, in `source`:
 * - "gemini": the AI service failed (with `code` naming how);
 * - "request": something about what was sent (no speech, unknown session, a change that cannot be made);
 * - "app": this server itself failed (set by the central error handler).
 */
function handleServiceError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof NoSpeechError) {
    res.status(400).json({ success: false, source: "request", message: err.message, code: "NO_SPEECH" });
    return;
  }
  if (err instanceof SessionNotFoundError) {
    res.status(404).json({ success: false, source: "request", message: "This plan could not be found on the server." });
    return;
  }
  if (err instanceof PlanStateError) {
    res.status(err.status).json({ success: false, source: "request", message: err.message });
    return;
  }
  if (err instanceof GeminiExtractionError) {
    console.error(`[${err.code}] ${err.message}`, err.details ?? err.cause ?? "");
    const { status, message } = GEMINI_ERROR_RESPONSES[err.code];
    res.status(status).json({ success: false, source: "gemini", message, code: err.code });
    return;
  }
  next(err);
}

export async function extractFromAudio(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = extractFromAudioSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { sessionId, data } = await startSessionFromAudio(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: "Requirements extracted successfully",
      sessionId,
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function clarify(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = clarifyPlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { sessionId, data } = await clarifySession(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: "Requirements updated successfully",
      sessionId,
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function getSessionById(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = sessionIdParamSchema.safeParse(req.params);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await getSession(parsed.data.sessionId, req.clientId);
    res.status(200).json({
      success: true,
      message: "Session fetched successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function listPlans(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { data, cacheHit } = await listSessions(req.clientId);
    res.setHeader("X-Cache", cacheHit ? "HIT" : "MISS");
    res.status(200).json({
      success: true,
      message: "Sessions fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}

export async function getPlanVersionByNumber(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = planVersionParamSchema.safeParse(req.params);
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const { data, cacheHit } = await getPlanVersion(parsed.data.sessionId, parsed.data.version, req.clientId);
    res.setHeader("X-Cache", cacheHit ? "HIT" : "MISS");
    res.status(200).json({
      success: true,
      message: "Plan version fetched successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function generate(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = generatePlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await generatePlan(parsed.data.sessionId, req.clientId);
    res.status(200).json({
      success: true,
      message: "Plan generated successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}

export async function improve(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = improvePlanSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }

  try {
    const data = await improvePlan(parsed.data, req.clientId);
    res.status(200).json({
      success: true,
      message: data.changed
        ? "Plan improved successfully"
        : data.noSpeech
          ? "No clear instruction detected in the audio."
          : "No changes were applied",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next);
  }
}
