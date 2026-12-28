import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { db, transaction, type Connection } from "./db";
import { HttpError } from "./auth";
import type { User } from "../lib/types";

const cents = z.number().int().min(0).max(1000000000);
const date = z.iso.date();
export const monthInput = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
export const reportPeriodInput = z
  .string()
  .regex(/^20\d{2}(-(0[1-9]|1[0-2]))?$/);
export const profileInput = z
  .object({
    companyId: z.uuid(),
    sellerId: z.uuid().nullable(),
    sharedSellerIds: z.array(z.uuid()).max(20).optional(),
    managerId: z.uuid().nullable(),
    expectedManagerId: z.uuid().optional(),
    soldOn: date.nullable(),
    firstServiceOn: date.nullable(),
    activeFrom: date.nullable(),
    activeUntil: date.nullable(),
    verified: z.boolean(),
    evidence: z.string().trim().min(3).max(2000),
  })
  .strict()
  .refine(
    (v) =>
      !v.activeUntil || Boolean(v.activeFrom && v.activeUntil >= v.activeFrom),
    "Active end must follow active start.",
  )
  .refine(
    (v) => !v.verified || Boolean(v.firstServiceOn && v.activeFrom),
    "Verified accounts require service and active dates.",
  );
export const linkInput = z
  .object({
    provider: z.enum(["stripe", "rjo"]),
    externalId: z.string().trim().min(1).max(200),
    companyId: z.uuid(),
  })
  .strict()
  .refine(
    (v) => v.provider !== "stripe" || /^cus_[A-Za-z0-9]+$/.test(v.externalId),
    "Use the Stripe customer ID.",
  );
export const rjoInvoiceInput = z
  .object({
    externalId: z.string().trim().min(1).max(200),
    customerId: z.string().trim().min(1).max(200),
    issuedOn: date,
    serviceStart: date,
    serviceEnd: date,
    totalCents: cents.refine((v) => v > 0),
    recurringCents: cents,
    reference: z.string().trim().min(3).max(500),
  })
  .strict()
  .refine(
    (v) => v.recurringCents <= v.totalCents && v.serviceEnd > v.serviceStart,
    "Check recurring amount and service dates.",
  );
export const checkInput = z
  .object({
    checkNumber: z.string().trim().min(1).max(100),
    amountCents: cents.refine((v) => v > 0),
    receivedOn: date,
    reference: z.string().trim().min(3).max(500),
  })
  .strict();
export const checkStatusInput = z
  .object({
    checkId: z.uuid(),
    depositedOn: date.nullable(),
    clearedOn: date.nullable(),
    returnedOn: date.nullable(),
  })
  .strict();
export const allocationInput = z
  .object({
    checkId: z.uuid(),
    invoiceId: z.uuid(),
    amountCents: cents.refine((v) => v > 0),
  })
  .strict();

export async function audit(
  tx: Connection,
  user: User,
  action: string,
  recordId: string,
  detail: unknown,
) {
  await tx.query(
    "INSERT INTO revenue_audit(id,actor_id,action,record_id,detail) VALUES($1,$2,$3,$4,$5)",
    [randomUUID(), user.id, action, recordId, JSON.stringify(detail)],
  );
}
export async function saveProfile(
  tx: Connection,
  input: z.infer<typeof profileInput>,
  user: User,
) {
  for (const id of [
    input.sellerId,
    input.managerId,
    ...(input.sharedSellerIds || []),
  ].filter(Boolean))
    if (!(await tx.query("SELECT id FROM users WHERE id=$1", [id])).rowCount)
      throw new HttpError(400, "Unknown team member.");
  const previous =
    (
      await tx.query("SELECT * FROM revenue_accounts WHERE company_id=$1", [
        input.companyId,
      ])
    ).rows[0] || null;
  // Older clients omit the original manager. They can still edit a shared
  // profile as long as the primary assignment is unchanged.
  const saved = await tx.query(
    `INSERT INTO revenue_accounts(company_id,seller_id,manager_id,sold_on,first_service_on,active_from,active_until,verified,evidence,shared_seller_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::uuid[],'{}'))
    ON CONFLICT(company_id) DO UPDATE SET seller_id=$2,manager_id=$3,sold_on=$4,first_service_on=$5,active_from=$6,active_until=$7,verified=$8,evidence=$9,shared_seller_ids=COALESCE($10::uuid[],revenue_accounts.shared_seller_ids),updated_at=now()
    WHERE revenue_accounts.co_manager_id IS NULL OR (
      revenue_accounts.manager_id=COALESCE($11::uuid,$3)
      AND revenue_accounts.co_manager_id<>$3
    )`,
    [
      input.companyId,
      input.sellerId,
      input.managerId,
      input.soldOn,
      input.firstServiceOn,
      input.activeFrom,
      input.activeUntil,
      input.verified,
      input.evidence,
      input.sharedSellerIds || null,
      input.expectedManagerId || null,
    ],
  );
  if (!saved.rowCount)
    throw new HttpError(
      409,
      "Check the current managers before saving. Shared accounts require a distinct primary manager.",
    );
  await audit(tx, user, "account-profile", input.companyId, {
    previous,
    next: input,
  });
}
export async function saveLink(
  tx: Connection,
  input: z.infer<typeof linkInput>,
  user: User,
) {
  const existing = (
    await tx.query(
      "SELECT company_id FROM revenue_links WHERE provider=$1 AND external_id=$2",
      [input.provider, input.externalId],
    )
  ).rows[0];
  if (existing && existing.company_id !== input.companyId)
    throw new HttpError(
      409,
      "This billing customer is already linked to another account.",
    );
  const linked = await tx.query(
    "INSERT INTO revenue_links(provider,external_id,company_id) VALUES($1,$2,$3) ON CONFLICT(provider,external_id) DO UPDATE SET external_id=EXCLUDED.external_id WHERE revenue_links.company_id=EXCLUDED.company_id RETURNING company_id",
    [input.provider, input.externalId, input.companyId],
  );
  if (!linked.rowCount)
    throw new HttpError(
      409,
      "This billing customer is already linked to another account.",
    );
  await audit(tx, user, "billing-link", input.externalId, input);
}
export async function addRjoInvoice(
  tx: Connection,
  input: z.infer<typeof rjoInvoiceInput>,
  user: User,
) {
  if (
    !(
      await tx.query(
        "SELECT 1 FROM revenue_links WHERE provider='rjo' AND external_id=$1",
        [input.customerId],
      )
    ).rowCount
  )
    throw new HttpError(400, "Link this RJO customer to an account first.");
  const existing = (
    await tx.query(
      "SELECT *,service_start::text start_date,service_end::text end_date,(issued_at AT TIME ZONE 'America/Chicago')::date::text issued_date FROM revenue_invoices WHERE provider='rjo' AND external_id=$1",
      [input.externalId],
    )
  ).rows[0];
  if (existing) {
    if (
      existing.total_cents !== input.totalCents ||
      existing.customer_id !== input.customerId ||
      existing.recurring_cents !== input.recurringCents ||
      existing.start_date !== input.serviceStart ||
      existing.end_date !== input.serviceEnd ||
      existing.issued_date !== input.issuedOn
    )
      throw new HttpError(
        409,
        "The invoice reference already has different amounts or service dates.",
      );
    return existing.id as string;
  }
  const id = randomUUID();
  await tx.query(
    `INSERT INTO revenue_invoices(id,provider,external_id,customer_id,currency,issued_at,service_start,service_end,total_cents,remaining_cents,recurring_cents,classification,status,reviewed,reference)
    VALUES($1,'rjo',$2,$3,'usd',$4::date::timestamp AT TIME ZONE 'America/Chicago',$5,$6,$7,$7,$8,$9,'open',true,$10)`,
    [
      id,
      input.externalId,
      input.customerId,
      input.issuedOn,
      input.serviceStart,
      input.serviceEnd,
      input.totalCents,
      input.recurringCents,
      input.recurringCents ? "recurring" : "other",
      input.reference,
    ],
  );
  await audit(tx, user, "rjo-invoice", id, input);
  return id;
}
export async function addCheck(
  tx: Connection,
  input: z.infer<typeof checkInput>,
  user: User,
) {
  const existing = (
    await tx.query(
      "SELECT *,received_on::text received_date FROM revenue_checks WHERE check_number=$1",
      [input.checkNumber],
    )
  ).rows[0];
  if (existing) {
    if (
      existing.amount_cents !== input.amountCents ||
      existing.received_date !== input.receivedOn ||
      existing.reference !== input.reference
    )
      throw new HttpError(
        409,
        "This check number has already been recorded with different details.",
      );
    return existing.id as string;
  }
  const id = randomUUID();
  await tx.query(
    "INSERT INTO revenue_checks(id,check_number,amount_cents,received_on,reference,created_by) VALUES($1,$2,$3,$4,$5,$6)",
    [
      id,
      input.checkNumber,
      input.amountCents,
      input.receivedOn,
      input.reference,
      user.id,
    ],
  );
  await audit(tx, user, "rjo-check", id, input);
  return id;
}
async function refreshCheckEntries(tx: Connection, checkId: string) {
  const check = (
    await tx.query(
      "SELECT *,cleared_on::text cleared_date,returned_on::text returned_date FROM revenue_checks WHERE id=$1",
      [checkId],
    )
  ).rows[0];
  const allocations = (
    await tx.query(
      "SELECT * FROM revenue_check_allocations WHERE check_id=$1",
      [checkId],
    )
  ).rows;
  for (const a of allocations) {
    if (check.cleared_date)
      await putEntry(tx, {
        provider: "rjo",
        externalId: `${a.id}:payment`,
        invoiceId: a.invoice_id,
        kind: "payment",
        amount: a.amount_cents,
        occurredAt: `${check.cleared_date}T12:00:00-06:00`,
        status: "confirmed",
        paymentReference: checkId,
        sourceReference: check.check_number,
      });
    if (check.returned_date && check.cleared_date)
      await putEntry(tx, {
        provider: "rjo",
        externalId: `${a.id}:return`,
        invoiceId: a.invoice_id,
        kind: "refund",
        amount: a.amount_cents,
        occurredAt: `${check.returned_date}T12:00:00-06:00`,
        status: "confirmed",
        paymentReference: checkId,
        sourceReference: check.check_number,
      });
    await tx.query(
      `UPDATE revenue_invoices SET remaining_cents=GREATEST(0,total_cents-COALESCE((SELECT sum(CASE WHEN kind IN ('payment','recovery') THEN amount_cents ELSE -amount_cents END) FROM revenue_entries WHERE invoice_id=$1 AND status='confirmed' AND kind<>'credit'),0)), updated_at=now() WHERE id=$1 AND provider='rjo'`,
      [a.invoice_id],
    );
  }
}
export async function updateCheck(
  tx: Connection,
  input: z.infer<typeof checkStatusInput>,
  user: User,
) {
  const old = (
    await tx.query(
      "SELECT *,received_on::text received_date,deposited_on::text deposited_date,cleared_on::text cleared_date,returned_on::text returned_date FROM revenue_checks WHERE id=$1 FOR UPDATE",
      [input.checkId],
    )
  ).rows[0];
  if (!old) throw new HttpError(404, "Check not found.");
  if (
    (input.depositedOn && input.depositedOn < old.received_date) ||
    (input.clearedOn &&
      (!input.depositedOn || input.clearedOn < input.depositedOn)) ||
    (input.returnedOn &&
      input.returnedOn <
        (input.clearedOn || input.depositedOn || old.received_date))
  )
    throw new HttpError(
      400,
      "Check dates must follow receipt and any recorded deposit or clearing.",
    );
  for (const [key, value] of [
    ["deposited_date", input.depositedOn],
    ["cleared_date", input.clearedOn],
    ["returned_date", input.returnedOn],
  ] as const)
    if (old[key] && old[key] !== value)
      throw new HttpError(
        409,
        "Recorded check dates are immutable. Record a return instead of removing a cleared payment.",
      );
  if (old.returned_on && !old.cleared_on && input.clearedOn)
    throw new HttpError(
      409,
      "A returned, uncleared check cannot later be marked cleared.",
    );
  await tx.query(
    "UPDATE revenue_checks SET deposited_on=$2,cleared_on=$3,returned_on=$4 WHERE id=$1",
    [input.checkId, input.depositedOn, input.clearedOn, input.returnedOn],
  );
  await refreshCheckEntries(tx, input.checkId);
  await audit(tx, user, "check-status", input.checkId, input);
}
export async function allocateCheck(
  tx: Connection,
  input: z.infer<typeof allocationInput>,
  user: User,
) {
  const check = (
    await tx.query("SELECT * FROM revenue_checks WHERE id=$1 FOR UPDATE", [
      input.checkId,
    ])
  ).rows[0];
  const invoice = (
    await tx.query("SELECT * FROM revenue_invoices WHERE id=$1 FOR UPDATE", [
      input.invoiceId,
    ])
  ).rows[0];
  if (!check || !invoice)
    throw new HttpError(404, "Check or invoice not found.");
  if (
    invoice.provider !== "rjo" &&
    !(
      await tx.query(
        "SELECT 1 FROM revenue_links s JOIN revenue_links r ON r.company_id=s.company_id AND r.provider='rjo' WHERE s.provider='stripe' AND s.external_id=$1",
        [invoice.customer_id],
      )
    ).rowCount
  )
    throw new HttpError(
      400,
      "Link this invoice's account to RJO before allocating a check.",
    );
  if (["void", "draft"].includes(invoice.status))
    throw new HttpError(400, "Allocate only finalized, non-void invoices.");
  const existing = (
    await tx.query(
      "SELECT * FROM revenue_check_allocations WHERE check_id=$1 AND invoice_id=$2",
      [input.checkId, input.invoiceId],
    )
  ).rows[0];
  if (existing) {
    if (existing.amount_cents !== input.amountCents)
      throw new HttpError(
        409,
        "This allocation already exists with a different amount.",
      );
    return;
  }
  if (check.returned_on)
    throw new HttpError(409, "A returned check cannot be allocated.");
  const used = Number(
    (
      await tx.query(
        "SELECT COALESCE(sum(amount_cents),0) total FROM revenue_check_allocations WHERE check_id=$1",
        [input.checkId],
      )
    ).rows[0].total,
  );
  const invoiceUsed = Number(
    (
      await tx.query(
        "SELECT COALESCE(sum(a.amount_cents),0) total FROM revenue_check_allocations a JOIN revenue_checks c ON c.id=a.check_id WHERE a.invoice_id=$1 AND c.returned_on IS NULL",
        [input.invoiceId],
      )
    ).rows[0].total,
  );
  const stripeSettled = Number(
    (
      await tx.query(
        "SELECT COALESCE(sum(CASE WHEN kind IN ('payment','credit','recovery') THEN amount_cents ELSE -amount_cents END),0) total FROM revenue_entries WHERE invoice_id=$1 AND provider='stripe' AND status='confirmed'",
        [input.invoiceId],
      )
    ).rows[0].total,
  );
  if (
    used + input.amountCents > check.amount_cents ||
    invoiceUsed + input.amountCents >
      invoice.total_cents - Math.max(0, stripeSettled)
  )
    throw new HttpError(
      409,
      "Allocation exceeds the check amount or invoice balance.",
    );
  await tx.query(
    "INSERT INTO revenue_check_allocations(id,check_id,invoice_id,amount_cents) VALUES($1,$2,$3,$4)",
    [randomUUID(), input.checkId, input.invoiceId, input.amountCents],
  );
  await refreshCheckEntries(tx, input.checkId);
  await audit(tx, user, "check-allocation", input.checkId, input);
}
export type EntryInput = {
  provider: "stripe" | "rjo";
  externalId: string;
  invoiceId?: string | null;
  stripeReceiptId?: string | null;
  kind:
    | "payment"
    | "refund"
    | "credit"
    | "credit_reversal"
    | "dispute"
    | "recovery";
  amount: number;
  occurredAt: string;
  status: "confirmed" | "pending" | "failed" | "void";
  paymentReference: string;
  sourceReference: string;
};
export async function putEntry(tx: Connection, e: EntryInput) {
  if (!Number.isSafeInteger(e.amount) || e.amount < 0 || e.amount > 1000000000)
    throw new Error("Invalid source amount");
  // An invoice payment keeps its ID across collection attempts. A later
  // successful attempt can replace the original failed Stripe charge.
  const saved = await tx.query(
    `INSERT INTO revenue_entries(id,provider,external_id,invoice_id,kind,amount_cents,occurred_at,status,payment_reference,source_reference,stripe_receipt_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT(provider,external_id) DO UPDATE SET amount_cents=$6,occurred_at=$7,status=$8,source_reference=$10,
      payment_reference=CASE WHEN EXCLUDED.provider='stripe' AND EXCLUDED.kind='payment' AND EXCLUDED.invoice_id IS NOT NULL
        THEN EXCLUDED.payment_reference ELSE revenue_entries.payment_reference END
    WHERE revenue_entries.invoice_id IS NOT DISTINCT FROM $4::uuid AND revenue_entries.stripe_receipt_id IS NOT DISTINCT FROM $11::text AND revenue_entries.kind=$5`,
    [
      randomUUID(),
      e.provider,
      e.externalId,
      e.invoiceId || null,
      e.kind,
      e.amount,
      e.occurredAt,
      e.status,
      e.paymentReference,
      e.sourceReference,
      e.stripeReceiptId || null,
    ],
  );
  if (saved.rowCount !== 1)
    throw new Error("Revenue entry belongs to another document or kind");
}

export const historyInput = z
  .object({
    accounts: z.array(profileInput).max(3000).default([]),
    links: z.array(linkInput).max(6000).default([]),
    invoices: z.array(rjoInvoiceInput).max(10000).default([]),
    checks: z
      .array(
        checkInput.extend({
          depositedOn: date.nullable().default(null),
          clearedOn: date.nullable().default(null),
          returnedOn: date.nullable().default(null),
        }),
      )
      .max(3000)
      .default([]),
    allocations: z
      .array(
        z
          .object({
            checkNumber: z.string(),
            invoiceReference: z.string(),
            amountCents: cents.refine((v) => v > 0),
          })
          .strict(),
      )
      .max(10000)
      .default([]),
  })
  .strict();
export async function importHistory(
  input: z.infer<typeof historyInput>,
  user: User,
  apply = false,
  expectedFingerprint?: string,
) {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  if (apply && expectedFingerprint !== fingerprint)
    throw new HttpError(409, "Preview this exact import before applying it.");
  return transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(17304568)");
    const counts = Object.fromEntries(
      Object.entries(input).map(([k, v]) => [k, v.length]),
    );
    if (
      (
        await tx.query("SELECT 1 FROM revenue_imports WHERE fingerprint=$1", [
          fingerprint,
        ])
      ).rowCount
    )
      return { fingerprint, counts, alreadyImported: true };
    await tx.query("SAVEPOINT history_preview");
    for (const account of input.accounts) await saveProfile(tx, account, user);
    for (const link of input.links) await saveLink(tx, link, user);
    for (const invoice of input.invoices)
      await addRjoInvoice(tx, invoice, user);
    for (const check of input.checks) {
      const { depositedOn, clearedOn, returnedOn, ...checkFields } = check;
      const id = await addCheck(tx, checkFields, user);
      const previous = (
        await tx.query("SELECT returned_on FROM revenue_checks WHERE id=$1", [
          id,
        ])
      ).rows[0];
      await updateCheck(
        tx,
        {
          checkId: id,
          depositedOn: check.depositedOn,
          clearedOn: check.clearedOn,
          returnedOn: previous.returned_on ? check.returnedOn : null,
        },
        user,
      );
    }
    for (const allocation of input.allocations) {
      const check = (
        await tx.query("SELECT id FROM revenue_checks WHERE check_number=$1", [
          allocation.checkNumber,
        ])
      ).rows[0];
      const invoice = (
        await tx.query(
          "SELECT id FROM revenue_invoices WHERE provider='rjo' AND external_id=$1",
          [allocation.invoiceReference],
        )
      ).rows[0];
      if (!check || !invoice)
        throw new HttpError(
          400,
          "Allocation references an unknown check or invoice.",
        );
      await allocateCheck(
        tx,
        {
          checkId: check.id,
          invoiceId: invoice.id,
          amountCents: allocation.amountCents,
        },
        user,
      );
    }
    for (const check of input.checks.filter((c) => c.returnedOn)) {
      const saved = (
        await tx.query("SELECT id FROM revenue_checks WHERE check_number=$1", [
          check.checkNumber,
        ])
      ).rows[0];
      await updateCheck(
        tx,
        {
          checkId: saved.id,
          depositedOn: check.depositedOn,
          clearedOn: check.clearedOn,
          returnedOn: check.returnedOn,
        },
        user,
      );
    }
    if (apply)
      await tx.query(
        "INSERT INTO revenue_imports(fingerprint,imported_by,counts) VALUES($1,$2,$3)",
        [fingerprint, user.id, JSON.stringify(counts)],
      );
    else await tx.query("ROLLBACK TO SAVEPOINT history_preview");
    return { fingerprint, counts, alreadyImported: false };
  });
}

// Stripe keeps the authoritative source balance. Locally confirmed RJO cash
// also settles the bill in reports without overwriting that imported evidence.
export const invoiceBalanceSql = `CASE WHEN i.provider='stripe' THEN GREATEST(0,i.remaining_cents-COALESCE((SELECT sum(CASE WHEN e.kind IN ('payment','recovery') THEN e.amount_cents ELSE -e.amount_cents END) FROM revenue_entries e WHERE e.invoice_id=i.id AND e.provider='rjo' AND e.status='confirmed' AND e.kind IN ('payment','refund','dispute','recovery')),0))::int ELSE i.remaining_cents END`;

export async function billingManagement(search = "") {
  const [accounts, links, invoices, checks, runs, remittances, receipts] =
    await Promise.all([
      db.query(
        `SELECT c.id,c.name,c.owner_id,a.seller_id,a.shared_seller_ids,a.manager_id,a.co_manager_id,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified,COALESCE(a.evidence,'') evidence FROM companies c LEFT JOIN revenue_accounts a ON a.company_id=c.id ORDER BY c.name`,
      ),
      db.query("SELECT * FROM revenue_links ORDER BY provider,external_id"),
      db.query(
        `SELECT i.*,${invoiceBalanceSql} remaining_cents,i.issued_at::text,i.service_start::text,i.service_end::text,l.company_id,c.name company_name,EXISTS(SELECT 1 FROM revenue_links r WHERE r.company_id=l.company_id AND r.provider='rjo') rjo_customer FROM revenue_invoices i LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id LEFT JOIN companies c ON c.id=l.company_id WHERE ($1='' OR i.external_id ILIKE $2 OR i.customer_id ILIKE $2 OR c.name ILIKE $2) ORDER BY i.issued_at DESC LIMIT 500`,
        [search, `%${search}%`],
      ),
      db.query(
        `SELECT c.*,c.received_on::text,c.deposited_on::text,c.cleared_on::text,c.returned_on::text,COALESCE((SELECT sum(amount_cents)::int FROM revenue_check_allocations WHERE check_id=c.id),0) allocated_cents FROM revenue_checks c WHERE ($1='' OR c.check_number ILIKE $2 OR c.reference ILIKE $2) ORDER BY c.received_on DESC LIMIT 500`,
        [search, `%${search}%`],
      ),
      db.query(
        "SELECT id,started_at,completed_at,status,invoices,error FROM revenue_sync_runs ORDER BY started_at DESC LIMIT 10",
      ),
      db.query(
        "SELECT *,received_on::text FROM revenue_remittances ORDER BY month DESC",
      ),
      db.query(
        "SELECT r.*,r.service_start::text,r.service_end::text,c.name company_name FROM revenue_stripe_receipts r LEFT JOIN revenue_links l ON l.provider='stripe' AND l.external_id=r.customer_id LEFT JOIN companies c ON c.id=l.company_id WHERE r.unallocated_cents>0 ORDER BY r.occurred_at DESC LIMIT 500",
      ),
    ]);
  return {
    accounts: accounts.rows,
    links: links.rows,
    invoices: invoices.rows,
    checks: checks.rows,
    runs: runs.rows,
    remittances: remittances.rows,
    receipts: receipts.rows,
    stripeConfigured: Boolean(
      process.env.REVENUE_STRIPE_SECRET_KEY &&
      process.env.REVENUE_STRIPE_ACCOUNT_ID,
    ),
  };
}
