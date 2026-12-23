import { publish, products } from "./directory";
import { collect, access } from "./sources";
import { reconcile, syncTags, tracked, people } from "./audience";
import { z } from "zod";
const env = process.env;
function required(key: string) {
  if (!env[key]) throw Error("Missing configuration");
  return env[key]!;
}
const ledger = z.object({
  start: z.string().datetime(),
  suite: z.string().datetime(),
  bindings: z.record(
    z.string().regex(/^[a-f0-9]{64}$/),
    z.object({
      person: z.string().regex(/^[a-f0-9]{64}$/),
      record: z.string().uuid(),
    }),
  ),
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
    "https://storage.googleapis.com/storage/v1/b/" + bucket + "/o/suite.json";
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
  const { start, suite, received, bindings } = ledger.parse(await file.json());
  const known = new Map(Object.entries(bindings));
  return {
    start,
    suite,
    legacy: new Set(received),
    known,
    async save() {
      if (known.size === Object.keys(bindings).length) return;
      const saved = await fetch(
        "https://storage.googleapis.com/upload/storage/v1/b/" +
          bucket +
          "/o?uploadType=media&name=suite.json&ifGenerationMatch=" +
          generation,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            start,
            suite,
            received,
            bindings: Object.fromEntries(known),
          }),
        },
      );
      if (!saved.ok) throw Error("Receipt write failed");
    },
  };
}
async function main() {
  const mode = required("MODE"),
    key = required("COMMAND_LEAD_INTAKE_SECRET");
  if (mode !== "pilot" && mode !== "live") throw Error("No active mode");
  const pilot =
    mode === "pilot"
      ? z.string().email().parse(required("PILOT_ADDRESS")).toLowerCase()
      : undefined;
  if (!pilot && env.PILOT_ADDRESS) throw Error("Pilot mismatch");
  const connections = {
    JewelLink: required("JEWELLINK_SOURCE"),
    Linkd: required("LINKD_SOURCE"),
    JewelHire: required("JEWELHIRE_SOURCE"),
    CountRetail: required("COUNTRETAIL_SOURCE"),
  };
  const scope = access.parse(JSON.parse(required("DIRECTORY_SCOPE")));
  const receipts = await storage();
  if (
    receipts.start !== required("START_AT") ||
    receipts.suite !== required("SUITE_START_AT")
  )
    throw Error("Cutover mismatch");
  const previous = pilot
    ? []
    : await tracked(connections.Linkd, receipts.known);
  const rows = await collect(
    connections,
    scope,
    pilot
      ? { pilot }
      : {
          start: new Date(receipts.start),
          suite: new Date(receipts.suite),
          tracked: previous,
        },
  );
  if (
    pilot &&
    (rows.some((row) => row.email !== pilot) ||
      !products.every((p) =>
        people(rows)
          .get(pilot)
          ?.some((a) => a.product === p),
      ))
  )
    throw Error("Pilot mismatch");
  const { changes, ...stats } = await reconcile(
    rows,
    receipts.known,
    receipts.legacy,
    (data) => publish(data, key),
  );
  if (pilot && stats.review) throw Error("Match needs review");
  // Clear managed tags only after all sources returned a complete snapshot.
  const active = people(rows);
  for (const email of previous) if (!active.has(email)) changes.set(email, []);
  await receipts.save();
  const updated = await syncTags(connections.Linkd, changes, pilot);
  console.log(JSON.stringify({ mode, people: active.size, updated, ...stats }));
  if (stats.review) throw Error("Review needed");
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
