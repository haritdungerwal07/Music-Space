import { openDatabase, seedDemoData } from "./db.js";

const db = await openDatabase();
const inserted = await seedDemoData(db);
console.log(inserted ? "Demo data seeded." : "Demo data already present.");
await db.close();
