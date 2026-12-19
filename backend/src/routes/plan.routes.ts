import { Router } from "express";
import {
  clarify,
  extractFromAudio,
  extractFromAudioAsync,
  generate,
  getJobById,
  getPlanVersionByNumber,
  getSessionById,
  improve,
  listPlans,
} from "../controllers/plan.controller.js";
import { requireClientId } from "../middleware/clientId.middleware.js";
import { aiRateLimit, clientAiRateLimit } from "../middleware/rateLimit.middleware.js";

const router = Router();

// Every plan route is scoped to the anonymous device in the x-client-id header.
router.use(requireClientId);

router.get("/", listPlans);
// aiRateLimit counts per IP in memory; clientAiRateLimit counts per client ID in Redis.
router.post("/extract-from-audio", aiRateLimit, clientAiRateLimit, extractFromAudio);
router.post("/extract-from-audio-async", aiRateLimit, clientAiRateLimit, extractFromAudioAsync);
router.get("/jobs/:jobId", getJobById);
router.post("/clarify", aiRateLimit, clientAiRateLimit, clarify);
router.post("/generate", clientAiRateLimit, generate);
router.post("/improve", aiRateLimit, clientAiRateLimit, improve);
router.get("/sessions/:sessionId", getSessionById);
router.get("/sessions/:sessionId/versions/:version", getPlanVersionByNumber);

export default router;
