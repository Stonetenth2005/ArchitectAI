import { GoogleGenAI } from "@google/genai";

const apiKey = process.env.GEMINI_API_KEY?.trim();

if (!apiKey) {
  throw new Error(
    "GEMINI_API_KEY is not set. Add it to backend/.env (see .env.example) — get a key at https://aistudio.google.com/apikey",
  );
}

/** Model used for audio transcription + requirement extraction. Override with GEMINI_MODEL. */
export const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";

export const ai = new GoogleGenAI({ apiKey });
