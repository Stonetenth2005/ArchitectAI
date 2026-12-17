import { Router } from "express";
import { clarify, extractFromAudio } from "../controllers/plan.controller.js";

const router = Router();

router.post("/extract-from-audio", extractFromAudio);
router.post("/clarify", clarify);

export default router;
