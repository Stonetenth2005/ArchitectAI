import type { NextFunction, Request, Response } from "express";
import type { ZodError } from "zod";
import { generatePlanSchema, improvePlanSchema } from "../schemas/improvement.schema.js";
import { clarifyPlanSchema, extractFromAudioSchema, sessionIdParamSchema } from "../schemas/plan.schema.js";
import { GeminiExtractionError, NoSpeechError } from "../services/gemini.service.js";
import {
  clarifySession,
  getSession,
  listSessions,
  SessionNotFoundError,
  startSessionFromAudio,
} from "../services/plan.service.js";
import { generatePlan, improvePlan, PlanStateError } from "../services/planner.service.js";

function sendValidationError(res: Response, error: ZodError): void {
  res.status(400).json({
    success: false,
    message: "Validation failed",
    errors: error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  });
}

/** Maps known failures to 400 / 404 / 409 / 422 / 502 / 504; anything else goes to the central error handler. */
function handleServiceError(err: unknown, res: Response, next: NextFunction, message: string): void {
  if (err instanceof NoSpeechError) {
    res.status(400).json({ success: false, message: err.message, code: "NO_SPEECH" });
    return;
  }
  if (err instanceof SessionNotFoundError) {
    res.status(404).json({ success: false, message: "Session not found" });
    return;
  }
  if (err instanceof PlanStateError) {
    res.status(err.status).json({ success: false, message: err.message });
    return;
  }
  if (err instanceof GeminiExtractionError) {
    console.error(`[${err.code}] ${err.message}`, err.details ?? err.cause ?? "");
    if (err.code === "GEMINI_TIMEOUT") {
      res.status(504).json({
        success: false,
        message: "Gemini took too long to respond. Please try again.",
        code: err.code,
      });
      return;
    }
    res.status(502).json({ success: false, message, code: err.code });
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
    handleServiceError(err, res, next, "Could not extract requirements from the audio. Please try again.");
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
    handleServiceError(err, res, next, "Could not update the requirements. Please try again.");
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
    handleServiceError(err, res, next, "Could not load the session.");
  }
}

export async function listPlans(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await listSessions(req.clientId);
    res.status(200).json({
      success: true,
      message: "Sessions fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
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
    handleServiceError(err, res, next, "Could not generate the plan.");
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
    handleServiceError(err, res, next, "Could not understand the change request. Please try again.");
  }
}
