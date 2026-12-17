import type { NextFunction, Request, Response } from "express";
import { extractFromAudioSchema } from "../schemas/plan.schema.js";
import { extractRequirementsFromAudio, GeminiExtractionError } from "../services/gemini.service.js";

export async function extractFromAudio(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = extractFromAudioSchema.safeParse(req.body ?? {});

  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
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
    if (err instanceof GeminiExtractionError) {
      console.error(`[${err.code}] ${err.message}`, err.details ?? err.cause ?? "");
      res.status(502).json({
        success: false,
        message: "Could not extract requirements from the audio. Please try again.",
        code: err.code,
      });
      return;
    }
    next(err);
  }
}
