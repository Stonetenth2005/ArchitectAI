import "dotenv/config";
import app from "./app.js";
import { initDatabase, pool } from "./config/db.js";

const PORT = Number(process.env.PORT) || 5000;

async function main(): Promise<void> {
  await initDatabase();
  console.log("Database tables ready");

  const server = app.listen(PORT, () => {
    console.log(`ArchitectAI backend listening on http://localhost:${PORT}`);
  });

  const shutdown = () => {
    server.close(() => {
      void pool.end().then(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
