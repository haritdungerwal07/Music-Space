import { openDatabase, seedDemoData } from "./db.js";

const db = openDatabase();
const inserted = seedDemoData(db);
console.log(inserted ? "Demo data seeded." : "Demo data already present.");
db.close();
