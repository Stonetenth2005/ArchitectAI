import type { NextFunction, Request, Response } from "express";
import type { ZodError } from "zod";
import { clarifyPlanSchema, extractFromAudioSchema } from "../schemas/plan.schema.js";
import {
  clarifyRequirements,
  extractRequirementsFromAudio,
  GeminiExtractionError,
} from "../services/gemini.service.js";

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

/** Maps a Gemini failure to a 502; anything else goes to the central error handler. */
function handleServiceError(err: unknown, res: Response, next: NextFunction, message: string): void {
  if (err instanceof GeminiExtractionError) {
    console.error(`[${err.code}] ${err.message}`, err.details ?? err.cause ?? "");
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
    const data = await extractRequirementsFromAudio(parsed.data);
    res.status(200).json({
      success: true,
      message: "Requirements extracted successfully",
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
    const data = await clarifyRequirements(parsed.data);
    res.status(200).json({
      success: true,
      message: "Requirements updated successfully",
      data,
    });
  } catch (err) {
    handleServiceError(err, res, next, "Could not update the requirements. Please try again.");
  }
}
