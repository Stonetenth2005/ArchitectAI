import "dotenv/config";
import app from "./app.js";
import { initDatabase, pool } from "./config/db.js";
import { closeVoiceQueue } from "./config/queue.js";
import { startVoiceWorker } from "./workers/voice.worker.js";

const PORT = Number(process.env.PORT) || 5000;

async function main(): Promise<void> {
  await initDatabase();
  console.log("Database tables ready");

  // Null when REDIS_URL is not set; the synchronous routes work either way.
  const voiceWorker = startVoiceWorker();

  const server = app.listen(PORT, () => {
    console.log(`ArchitectAI backend listening on http://localhost:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Stop taking requests, let running voice jobs finish, then let go of Redis and the database.
    server.close(() => {
      void (async () => {
        await voiceWorker?.close();
        await closeVoiceQueue();
        await pool.end();
      })()
        .catch((err) => console.error("Error during shutdown:", err))
        .finally(() => process.exit(0));
    });
    // Idle keep-alive connections would otherwise hold server.close() open.
    server.closeIdleConnections();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
