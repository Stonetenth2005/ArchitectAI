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

const router = Router();

// Every plan route is scoped to the anonymous device in the x-client-id header.
router.use(requireClientId);

router.get("/", listPlans);
router.post("/extract-from-audio", extractFromAudio);
router.post("/clarify", clarify);
router.post("/generate", generate);
router.post("/improve", improve);
router.get("/sessions/:sessionId", getSessionById);

export default router;
