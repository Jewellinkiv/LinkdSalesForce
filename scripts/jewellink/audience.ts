import { createHash } from "node:crypto";
import {
  database,
  products,
  identity,
  payload,
  type Account,
  type Product,
} from "./directory";
const anyProduct = "Product · Any";
export function tags(membership: Iterable<Product>) {
  const set = new Set(membership);
  const active = products.filter((p) => set.has(p));
  return active.length
    ? [
        anyProduct,
        ...active.map((p) => "Product · " + p),
        active.length === 1 ? "Only · " + active[0] : "Product · Multiple",
      ]
    : [];
}
const managed = [
  ...new Set([...tags(products), ...products.flatMap((p) => tags([p]))]),
];
const directories = [
  "command_newsletter_subscriber",
  "command_newsletter_subscriber_linkd",
  "command_newsletter_subscriber_jewellink",
  "command_newsletter_subscriber_journal",
];
export function people(rows: Account[]) {
  const groups = new Map<string, Account[]>();
  for (const row of rows) {
    if (!payload(row)) continue;
    const email = row.email.trim().toLowerCase();
    if (!groups.has(email)) groups.set(email, []);
    groups.get(email)!.push(row);
  }
  return groups;
}
export const digest = (value: string) =>
  createHash("sha256")
    .update("suite:" + value)
    .digest("hex");
export type Receipt = { person: string; record: string };
const normalizedName = (row: Account) =>
  row.contact.trim().toLowerCase().replace(/\s+/g, " ");
export const personDigest = (row: Account) =>
  digest(row.email.trim().toLowerCase() + "\n" + normalizedName(row));
// A reviewed account must still point to the same inbox, company and person.
// Pin the canonical spelling too, so a changed profile requires a fresh review.
export const reviewMarker = (row: Account) =>
  digest("review-account:" + identity(row));
export const reviewedProfile = (row: Account) =>
  digest(
    "review-profile:" +
      JSON.stringify([identity(row), row.companyId, personDigest(row)]),
  );
function reviewedPerson(row: Account, known: Map<string, Receipt>) {
  const review = known.get(reviewMarker(row));
  if (!review) return personDigest(row);
  const email = row.email.trim().toLowerCase();
  const keys = [
    reviewedProfile(row),
    identity(row),
    digest("email:" + email),
    digest((row.product ?? "JewelLink") + ":" + email),
  ];
  for (const key of keys) {
    const receipt = known.get(key);
    if (
      !receipt ||
      receipt.person !== review.person ||
      receipt.record !== review.record
    )
      return null;
  }
  return review.person;
}
export async function reconcile(
  rows: Account[],
  known: Map<string, Receipt>,
  legacy: Set<string>,
  publish: (
    data: NonNullable<ReturnType<typeof payload>>,
  ) => Promise<{ id: string; duplicate: boolean } | null>,
) {
  const changes = new Map<string, string[]>();
  let accepted = 0,
    duplicate = 0,
    review = 0,
    deferred = 0;
  for (const [email, accounts] of people(rows)) {
    const person = reviewedPerson(accounts[0], known);
    if (
      !person ||
      accounts.some((row) => reviewedPerson(row, known) !== person)
    ) {
      review++;
      console.warn("Review directory match " + identity(accounts[0]));
      changes.set(email, []);
      continue;
    }
    const active = new Map<Product, Account>();
    const records = new Set<string>();
    let conflict = false;
    for (const row of accounts) {
      const p = row.product ?? "JewelLink";
      if (!active.has(p)) active.set(p, row);
      for (const prior of [
        known.get(identity(row)),
        known.get(digest(p + ":" + email)),
        known.get(digest("email:" + email)),
      ]) {
        if (!prior) continue;
        if (prior.person !== person) conflict = true;
        records.add(prior.record);
      }
    }
    if (records.size > 1) conflict = true;
    if (!conflict) {
      for (const [p, row] of active) {
        const key = digest(p + ":" + email);
        if (known.has(key)) continue;
        if (accepted + duplicate >= 100) {
          deferred++;
          break;
        }
        // Replay a legacy receipt against the signed endpoint to recover its record ID.
        const original = accounts.find(
          (a) => (a.product ?? "JewelLink") === p && legacy.has(identity(a)),
        );
        const ack = await publish(payload(original ?? row)!);
        if (!ack) {
          conflict = true;
          break;
        }
        records.add(ack.id);
        if (records.size > 1) {
          conflict = true;
          break;
        }
        known.set(key, { person, record: ack.id });
        known.set(digest("email:" + email), { person, record: ack.id });
        if (ack.duplicate) duplicate++;
        else accepted++;
      }
    }
    if (conflict) {
      review++;
      console.warn("Review directory match " + identity(accounts[0]));
      changes.set(email, []);
    } else if (
      [...active.keys()].every((p) => known.has(digest(p + ":" + email)))
    ) {
      for (const row of accounts) {
        known.set(
          identity(row),
          known.get(digest((row.product ?? "JewelLink") + ":" + email))!,
        );
      }
      changes.set(email, tags(active.keys()));
    }
  }
  return { changes, accepted, duplicate, review, deferred };
}
// Update existing opted-in rows only. Never call signup, create a member,
// change evidence or use a publication's consent to populate another.
export async function syncTags(
  url: string,
  changes: Map<string, string[]>,
  pilot?: string,
  rollback = false,
) {
  if (
    pilot &&
    ([...changes.keys()].some((k) => k !== pilot) || changes.size !== 1)
  )
    throw Error("Pilot mismatch");
  const db = database(url);
  await db.connect();
  let changed = 0;
  try {
    await db.query(
      "BEGIN; SET LOCAL ROLE linkd_newsletter_intake;SET LOCAL statement_timeout='15s'; SET LOCAL lock_timeout='2s'",
    );
    const input = JSON.stringify(
      [...changes].map(([address, tags]) => ({ address, tags })),
    );
    for (const table of directories) {
      const result = await db.query(
        `WITH desired AS (
 SELECT address,tags FROM jsonb_to_recordset($1::jsonb) AS x(address text,tags text[])
 ), locked AS (
 SELECT s.address,ARRAY(SELECT t FROM unnest(s.tags) t WHERE NOT (t=ANY($2::text[])))||d.tags AS wanted
 FROM public.${table} s JOIN desired d USING(address)
 WHERE s.status='subscribed' AND ($3::text IS NULL OR s.address=$3)
 ORDER BY s.address FOR UPDATE OF s
 )
 UPDATE public.${table} s SET tags=l.wanted, updated_at=now()
 FROM locked l WHERE s.address=l.address AND s.status='subscribed' AND s.tags IS DISTINCT FROM l.wanted`,
        [input, managed, pilot ?? null],
      );
      changed += result.rowCount ?? 0;
    }
    await db.query(rollback ? "ROLLBACK" : "COMMIT");
    return changed;
  } finally {
    await db.end();
  }
}
export async function tracked(url: string, known: Map<string, Receipt>) {
  const db = database(url);
  await db.connect();
  try {
    await db.query(
      "BEGIN READ ONLY;SET LOCAL ROLE linkd_newsletter_intake;SET LOCAL statement_timeout='10s'",
    );
    const result = await db.query<{ address: string }>(
      directories
        .map(
          (t) =>
            "SELECT address FROM public." +
            t +
            " WHERE status='subscribed' AND encode(sha256(convert_to('suite:email:'||address,'UTF8')),'hex') = ANY($1::text[])",
        )
        .join(" UNION "),
      [[...known.keys()]],
    );
    return result.rows
      .map((r) => r.address)
      .filter((a) => products.some((p) => known.has(digest(p + ":" + a))));
  } finally {
    await db.end();
  }
}
