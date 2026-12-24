import { database } from "../jewellink/directory";
import { withdrawals } from "./reader";
async function main() {
  const env = process.env;
  const mode = env.MODE;
  if (mode !== "live" && mode !== "preview") throw Error("Invalid mode");
  const now = new Date();
  // Overlap two days on each poll and repeat the full read daily for outage recovery.
  const full =
    mode === "preview" || (now.getUTCHours() === 7 && now.getUTCMinutes() < 10);
  const { blocks, malformed } = await withdrawals(
    env.AUDIENCE_KEY || "",
    env.AUDIENCE_LIST || "",
    full ? null : new Date(now.getTime() - 48 * 3600000),
  );
  let added = 0;
  if (blocks.length) {
    const db = database(env.DATABASE_URL || "");
    await db.connect();
    try {
      await db.query(
        "BEGIN; SET LOCAL ROLE linkd_newsletter_events;SET LOCAL statement_timeout='20s'; SET LOCAL lock_timeout='2s'",
      );
      // Existing denials are permanent. Concurrent imports cannot overwrite them.
      const r = await db.query(
        `INSERT INTO command_newsletter_block(address,reason)
         SELECT address,reason FROM jsonb_to_recordset($1::jsonb) AS x(address text,reason text)
         ORDER BY address ON CONFLICT DO NOTHING`,
        [JSON.stringify(blocks)],
      );
      added = r.rowCount ?? 0;
      await db.query(mode === "live" ? "COMMIT" : "ROLLBACK");
    } finally {
      await db.end();
    }
  }
  console.log(
    JSON.stringify({ mode, full, checked: blocks.length, malformed, added }),
  );
}
main().catch(() => {
  console.error("Withdrawal sync failed. Check the source and database.");
  process.exitCode = 1;
});
