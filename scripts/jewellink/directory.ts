import { createHash, createHmac } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";

export const endpoint =
  "https://linkd-v2-api-en5ridjafa-uc.a.run.app/api/command-centre/leads/intake";
export type Account = {
  id: string;
  created: Date;
  companyId: string;
  company: string;
  contact: string;
  email: string;
  verified: boolean;
};
export function identity(row: Account) {
  return createHash("sha256")
    .update("jewellink:user:" + row.id)
    .digest("hex");
}
export function payload(row: Account) {
  const email = row.email.trim().toLowerCase(),
    company = row.company.trim(),
    contact = row.contact.trim();
  if (
    !row.id ||
    !row.companyId ||
    !company ||
    company.length > 250 ||
    !contact ||
    contact.length > 200 ||
    !z.string().email().max(254).safeParse(email).success ||
    /@(example\.(com|net|org)|[^@]+\.(test|invalid|localhost))$/.test(email) ||
    /^(test|demo|sandbox)(\s|$)/i.test(company)
  )
    return null;
  return {
    source: "website",
    externalId: "jewellink-user:" + identity(row),
    version: 1,
    occurredAt: row.created.toISOString(),
    // This is a person, not a new company or a sale. Store names are not unique.
    company: "",
    contact,
    email,
    sourceLabel: "JewelLink · New users",
    sourceUrl: "https://ai.jewellink.com/",
    event: "history",
    stage: "Directory",
    notes:
      "JewelLink account created at " +
      company +
      ". " +
      (row.verified ? "Account email verified." : "Account email unverified.") +
      " No newsletter consent inferred.",
  };
}
// Read the application accounts, never retailers' clients or marketing tables.
// Revisit initially inactive or incomplete accounts when their onboarding finishes.
export async function accounts(
  connection: string,
  start: Date,
  pilot?: string,
) {
  const url = new URL(connection);
  if (!url.hostname.endsWith(".psdb.cloud") || !url.password)
    throw Error("Source configuration");
  const db = new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000,
  });
  await db.connect();
  try {
    await db.query(
      "BEGIN READ ONLY; SET LOCAL statement_timeout='15s'; SET LOCAL TIME ZONE 'UTC'",
    );
    const rows = (
      await db.query<Account>(
        `
     SELECT u.id, u."createdAt" AT TIME ZONE 'UTC' AS created, u."companyId",
       coalesce(nullif(trim(c.name),''),c."companyName",'') AS company,
       coalesce(nullif(trim(u."fullName"),''),concat_ws(' ',u."firstName",u."lastName")) AS contact,
       lower(trim(u.email)) AS email,u."emailVerified" IS NOT NULL AS verified
     FROM public."user" u JOIN public.franchize c ON c.id=u."companyId"
     WHERE u."isActive" AND c."isActive" AND NOT c."isDemo" AND NOT c."demoSampleData"
       AND NOT u."isExternalAcademyLearner" AND length(trim(u.email))>0
       AND u."createdAt" >= $1::timestamp AND u."createdAt" < now() AT TIME ZONE 'UTC'
       AND ($2::text IS NULL OR lower(trim(u.email))=$2)
     ORDER BY u."createdAt",u.id`,
        [start.toISOString(), pilot ?? null],
      )
    ).rows;
    await db.query("ROLLBACK");
    return rows;
  } finally {
    await db.end();
  }
}

export async function deliver(
  data: NonNullable<ReturnType<typeof payload>>,
  key: string,
  send: typeof fetch = fetch,
) {
  if (key.length < 32) throw Error("Intake unavailable");
  const raw = JSON.stringify(data),
    at = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", key)
    .update("command-leads/v1:" + at + ":" + raw)
    .digest("hex");
  const r = await send(endpoint, {
    method: "POST",
    redirect: "error",
    body: raw,
    signal: AbortSignal.timeout(20000),
    headers: {
      "content-type": "application/json",
      "x-lead-at": at,
      "x-lead-signature": signature,
    },
  });
  if (r.status === 409) return "review";
  if (r.status !== 200) throw Error("Intake status " + r.status);
  const ack = z
    .object({ id: z.string().uuid(), duplicate: z.boolean() })
    .parse(await r.json());
  return ack.duplicate ? "duplicate" : "accepted";
}
