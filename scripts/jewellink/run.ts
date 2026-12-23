import { accounts, deliver, identity, payload } from "./directory";
import { z } from "zod";
const env = process.env;
function required(key: string) {
  if (!env[key]) throw Error("Missing configuration");
  return env[key]!;
}
const ledger = z.object({
  start: z.string().datetime(),
  received: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
});
async function storage() {
  const bucket = required("RECEIPT_BUCKET");
  if (!/^[a-z0-9-]+$/.test(bucket)) throw Error("Invalid bucket");
  const token = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    {
      headers: { "Metadata-Flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!token.ok) throw Error("Unavailable job identity");
  const { access_token } = await token.json();
  const headers = { Authorization: "Bearer " + access_token };
  const url =
    "https://storage.googleapis.com/storage/v1/b/" +
    bucket +
    "/o/receipts.json";
  const options = {
    headers,
    redirect: "error" as const,
    signal: AbortSignal.timeout(12000),
  };
  const meta = await fetch(url + "?fields=generation", options);
  if (!meta.ok) throw Error("Missing receipt ledger");
  const { generation } = await meta.json();
  if (!/^\d+$/.test(generation)) throw Error("Invalid generation");
  const file = await fetch(
    url + "?alt=media&generation=" + generation,
    options,
  );
  if (!file.ok) throw Error("Receipt changed");
  const { start, received } = ledger.parse(await file.json());
  const known = new Set(received);
  return {
    start,
    known,
    async save() {
      if (known.size === received.length) return;
      const saved = await fetch(
        "https://storage.googleapis.com/upload/storage/v1/b/" +
          bucket +
          "/o?uploadType=media&name=receipts.json&ifGenerationMatch=" +
          generation,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ start, received: [...known] }),
        },
      );
      if (!saved.ok) throw Error("Receipt write failed");
    },
  };
}
async function main() {
  const mode = required("MODE"),
    key = required("COMMAND_LEAD_INTAKE_SECRET");
  const connection = required("JEWELLINK_SOURCE");
  if (mode === "pilot") {
    const address = required("PILOT_ADDRESS").toLowerCase();
    const rows = await accounts(connection, new Date(0), address);
    if (rows.length !== 1 || rows[0].email !== address)
      throw Error("Pilot mismatch");
    const item = payload(rows[0]);
    if (!item) throw Error("Pilot unavailable");
    const result = await deliver(item, key);
    console.log(JSON.stringify({ mode, result }));
    if (result === "review") throw Error("Match needs review");
    return;
  }
  if (mode !== "live" || env.PILOT_ADDRESS) throw Error("No active mode");
  const receipts = await storage();
  if (receipts.start !== required("START_AT")) throw Error("Cutover mismatch");
  const rows = await accounts(connection, new Date(receipts.start));
  let accepted = 0,
    duplicate = 0,
    review = 0,
    excluded = 0;
  try {
    for (const row of rows) {
      const hash = identity(row);
      if (receipts.known.has(hash)) continue;
      const item = payload(row);
      if (!item) {
        excluded++;
        continue;
      }
      const result = await deliver(item, key);
      if (result === "review") {
        review++;
        console.warn("Review directory match " + hash);
        continue;
      }
      receipts.known.add(hash);
      if (result === "accepted") accepted++;
      else duplicate++;
      if (accepted + duplicate === 100) break;
    }
  } finally {
    await receipts.save();
    console.log(
      JSON.stringify({ mode, accepted, duplicate, review, excluded }),
    );
  }
  if (review) throw Error("Review needed");
}
main().catch((error) => {
  const message = String(error?.message);
  console.error(
    /^(Intake status \d+|Receipt write failed|Missing receipt ledger|Receipt changed|Cutover mismatch|Review needed|Pilot mismatch|Pilot unavailable|Source configuration|Match needs review)$/.test(
      message,
    )
      ? message
      : "Directory intake failed",
  );
  process.exitCode = 1;
});
