import { openDatabase, seedCommunityData, seedDemoData } from "./db.js";
import { createApp } from "./app.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

const db = openDatabase();
if (process.env.SEED_DEMO !== "false") {
  seedDemoData(db);
  seedCommunityData(db);
}

const server = createApp(db);

server.listen(PORT, HOST, () => {
  console.log(`MusicSpace running at http://${HOST}:${PORT}`);
  console.log(`Database: SQLite (${process.env.DATABASE_PATH || "data/musicspace.db"})`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
