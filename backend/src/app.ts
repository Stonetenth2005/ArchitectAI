import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import planRoutes from "./routes/plan.routes.js";

const app = express();

app.use(cors());
// Base64 audio uploads are far larger than Express's default 100 KB body limit.
app.use(express.json({ limit: "5mb" }));

app.get("/health", (_req, res) => {
  res.json({ success: true, message: "OK" });
});

app.use("/api/plans", planRoutes);

// 404 for unknown routes
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// Centralized error handler (must keep all 4 params so Express treats it as one)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ success: false, message: "Malformed JSON body" });
    return;
  }
  if (typeof err === "object" && err !== null && "type" in err && err.type === "entity.too.large") {
    res.status(413).json({ success: false, message: "Request body too large (max 5 MB). Record a shorter clip." });
    return;
  }
  console.error(err);
  res.status(500).json({ success: false, message: "Internal server error" });
});

export default app;
