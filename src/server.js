import { openDatabase, seedCommunityData, seedDemoData } from "./db.js";
import { createApp } from "./app.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

const db = await openDatabase();
if (process.env.SEED_DEMO !== "false") {
  await seedDemoData(db);
  await seedCommunityData(db);
}

const server = createApp(db);

server.listen(PORT, HOST, () => {
  console.log(`MusicSpace running at http://${HOST}:${PORT}`);
  if (db.dialect === "postgres") {
    console.log("Database: PostgreSQL / Supabase (persistent cloud storage)");
  } else {
    console.log(`Database: SQLite (${process.env.DATABASE_PATH || "data/musicspace.db"})`);
    if (process.env.RENDER) {
      console.warn(
        "WARNING: Running on Render without DATABASE_URL! Local SQLite data will be wiped on spin-down or redeploy. Set DATABASE_URL to your Supabase PostgreSQL connection string."
      );
    }
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  });
}
