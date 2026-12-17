import { Router } from "express";
import { extractFromAudio } from "../controllers/plan.controller.js";

const router = Router();

router.post("/extract-from-audio", extractFromAudio);

export default router;
