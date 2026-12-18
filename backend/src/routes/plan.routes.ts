import { Router } from "express";
import {
  clarify,
  extractFromAudio,
  generate,
  getSessionById,
  improve,
  listPlans,
} from "../controllers/plan.controller.js";
import { requireClientId } from "../middleware/clientId.middleware.js";
import { aiRateLimit } from "../middleware/rateLimit.middleware.js";

const router = Router();

// Every plan route is scoped to the anonymous device in the x-client-id header.
router.use(requireClientId);

router.get("/", listPlans);
router.post("/extract-from-audio", aiRateLimit, extractFromAudio);
router.post("/clarify", aiRateLimit, clarify);
router.post("/generate", generate);
router.post("/improve", aiRateLimit, improve);
router.get("/sessions/:sessionId", getSessionById);

export default router;
