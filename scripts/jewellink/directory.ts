import { createHash, createHmac } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";

export const endpoint =
  "https://linkd-v2-api-en5ridjafa-uc.a.run.app/api/command-centre/leads/intake";
export const products = [
  "JewelLink",
  "Linkd",
  "JewelHire",
  "CountRetail",
] as const;
export type Product = (typeof products)[number];
const sites = {
  JewelLink: "https://ai.jewellink.com/",
  Linkd: "https://linkd.com/",
  JewelHire: "https://jewelhire.com/",
  CountRetail: "https://countretail.com/",
};
export type Account = {
  product?: Product;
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
    .update((row.product ?? "JewelLink").toLowerCase() + ":user:" + row.id)
    .digest("hex");
}
export function payload(row: Account) {
  const product = row.product ?? "JewelLink",
    email = row.email.trim().toLowerCase(),
    company = (row.company ?? "").trim(),
    contact = (row.contact ?? "").trim();
  if (
    !row.id ||
    !row.companyId ||
    !company ||
    company.length > 250 ||
    !contact ||
    contact.length > 200 ||
    !z.string().email().max(254).safeParse(email).success ||
    /@(example\.(com|net|org)|[^@]+\.(test|invalid|localhost))$/.test(email) ||
    /\b(demo|sandbox|practice|test|qa)\b/i.test(company)
  )
    return null;
  return {
    source: "website",
    externalId: product.toLowerCase() + "-user:" + identity(row),
    version: 1,
    occurredAt: row.created.toISOString(),
    // This is a person, not a new company or a sale. Store names are not unique.
    company: "",
    contact,
    email,
    sourceLabel: product + " · New users",
    sourceUrl: sites[product],
    event: "history",
    stage: "Directory",
    notes:
      product +
      " account created at " +
      company +
      ". " +
      (product === "JewelLink"
        ? row.verified
          ? "Account email verified."
          : "Account email unverified."
        : "Active product access.") +
      " No newsletter consent inferred.",
  };
}
export function database(connection: string) {
  const url = new URL(connection);
  if (!url.hostname.endsWith(".psdb.cloud") || !url.password)
    throw Error("Source configuration");
  return new Client({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000,
  });
}
export async function publish(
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
  if (r.status === 409) return null;
  if (r.status !== 200) throw Error("Intake status " + r.status);
  const ack = z
    .object({ id: z.string().uuid(), duplicate: z.boolean() })
    .parse(await r.json());
  return ack;
}
export async function deliver(...args: Parameters<typeof publish>) {
  const ack = await publish(...args);
  return ack ? (ack.duplicate ? "duplicate" : "accepted") : "review";
}
