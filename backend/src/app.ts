import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { apiRateLimit } from "./middleware/rateLimit.middleware.js";
import planRoutes from "./routes/plan.routes.js";

const app = express();

app.disable("x-powered-by");
// Behind a hosting proxy (Render, etc.) the caller's address is in X-Forwarded-For. Trust only
// the given number of proxy hops, so the header cannot be used to dodge the rate limit.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));

// No cookies or browser sessions are used, so any origin may call the API.
app.use(cors());
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Logs every request on arrival and on completion, so the terminal shows
// whether the phone reached the server and how long the response took.
app.use((req, res, next) => {
  const startedAt = Date.now();
  console.log(`--> ${req.method} ${req.originalUrl} from ${req.ip}`);
  res.on("finish", () => {
    console.log(`<-- ${req.method} ${req.originalUrl} ${res.statusCode} in ${Date.now() - startedAt} ms`);
  });
  res.on("close", () => {
    if (!res.writableFinished) {
      console.log(`<-- ${req.method} ${req.originalUrl} client disconnected after ${Date.now() - startedAt} ms`);
    }
  });
  next();
});
app.use(apiRateLimit);
// Base64 audio uploads are far larger than Express's default 100 KB body limit.
app.use(express.json({ limit: "5mb" }));

app.get("/health", (_req, res) => {
  res.json({ success: true, message: "OK" });
});

app.use("/api/plans", planRoutes);

// 404 for unknown routes
app.use((_req, res) => {
  res.status(404).json({ success: false, source: "app", message: "Route not found" });
});

// Centralized error handler (must keep all 4 params so Express treats it as one)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ success: false, source: "request", message: "Malformed JSON body" });
    return;
  }
  if (typeof err === "object" && err !== null && "type" in err && err.type === "entity.too.large") {
    res.status(413).json({ success: false, source: "request", message: "The recording is too large to send (max 5 MB). Record a shorter clip." });
    return;
  }
  console.error(err);
  // Errors from the database driver and from Node's networking carry a string `code`
  // (e.g. "ECONNREFUSED", or a Postgres SQLSTATE such as "57P01"); nothing else here does.
  const databaseFailed = typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string";
  res.status(500).json({
    success: false,
    source: "app",
    code: databaseFailed ? "DATABASE_ERROR" : "INTERNAL_ERROR",
    message: databaseFailed
      ? "The ArchitectAI server could not read or save your plan in its database. This is an app problem, not the AI service. Please try again in a moment."
      : "The ArchitectAI server hit an unexpected error. This is an app problem, not the AI service. Please try again.",
  });
});

export default app;
