import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { db, transaction } from "./db";
import { HttpError } from "./auth";
import { putEntry, type EntryInput } from "./revenue-ledger";
import { boundedText } from "./webhooks";
import { enqueue } from "./domain";

const objectId = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : value?.id || null;
const instant = (value: number) => new Date(value * 1000).toISOString();
const dateOnly = (value: number) => instant(value).slice(0, 10);
export function revenueStripe() {
  const key = process.env.REVENUE_STRIPE_SECRET_KEY;
  if (!key || !process.env.REVENUE_STRIPE_ACCOUNT_ID)
    throw new HttpError(503, "Stripe revenue access is not configured.");
  return new Stripe(key, {
    apiVersion: "2026-11-18.endive",
    maxNetworkRetries: 2,
    timeout: 20000,
  });
}

// Preserve every cent when one Stripe charge pays several invoices.
export function apportioned(
  amount: number,
  shares: { id: string; amount: number }[],
  denominator: number,
): Map<string, number> {
  if (
    denominator <= 0 ||
    shares.some((s) => s.amount < 0) ||
    shares.reduce((s, v) => s + v.amount, 0) > denominator
  )
    throw new Error("Invalid payment allocation");
  const portions = [
    ...shares,
    {
      id: "~unallocated",
      amount: denominator - shares.reduce((s, v) => s + v.amount, 0),
    },
  ].map((s) => ({
    ...s,
    value: Math.floor((amount * s.amount) / denominator),
    fraction: (amount * s.amount) % denominator,
  }));
  let remaining = amount - portions.reduce((s, v) => s + v.value, 0);
  for (const portion of portions.sort(
    (a, b) =>
      b.fraction - a.fraction || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  ))
    if (remaining > 0) {
      portion.value++;
      remaining--;
    }
  return new Map(portions.map((p) => [p.id, p.value]));
}
export function invoiceClassification(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
) {
  const recurring =
    lines.length > 0 &&
    lines.every(
      (l) =>
        Boolean(l.subscription || l.parent?.subscription_item_details) &&
        !l.parent?.subscription_item_details?.proration &&
        l.amount >= 0,
    );
  const samePeriod =
    lines.length > 0 &&
    lines.every(
      (l) =>
        l.period.start === lines[0].period.start &&
        l.period.end === lines[0].period.end,
    );
  const other =
    lines.length > 0 &&
    lines.every(
      (l) =>
        !l.subscription &&
        !l.parent?.subscription_item_details &&
        l.amount >= 0,
    );
  return {
    classification:
      recurring && samePeriod ? "recurring" : other ? "other" : "review",
    recurringCents:
      recurring && samePeriod
        ? Math.max(0, Math.min(invoice.total, invoice.total_excluding_tax ?? 0))
        : 0,
    serviceStart: samePeriod ? dateOnly(lines[0].period.start) : null,
    serviceEnd: samePeriod ? dateOnly(lines[0].period.end) : null,
    reason:
      recurring && samePeriod
        ? invoice.total_excluding_tax === null
          ? "Tax-exclusive amount unavailable"
          : ""
        : other
          ? ""
          : "Mixed items, prorations, or service periods need classification",
  };
}

async function chargeAdjustments(
  stripe: Stripe,
  charge: Stripe.Charge,
  share: (amount: number) => number,
  suffix: string,
) {
  const evidence: Omit<EntryInput, "invoiceId">[] = [];
  // Zero means Stripe has no refunds; an absent field still takes the full path.
  if (charge.amount_refunded !== 0)
    for await (const refund of stripe.refunds.list({
      charge: charge.id,
      limit: 100,
    })) {
      const rb = objectId(refund.balance_transaction)
        ? await stripe.balanceTransactions.retrieve(
            objectId(refund.balance_transaction)!,
          )
        : null;
      evidence.push({
        provider: "stripe",
        externalId: `${refund.id}:${suffix}`,
        kind: "refund",
        amount: share(refund.amount),
        occurredAt: instant(rb?.created || refund.created),
        status:
          refund.status === "succeeded"
            ? "confirmed"
            : ["failed", "canceled"].includes(refund.status || "")
              ? "failed"
              : "pending",
        paymentReference: charge.id,
        sourceReference: refund.id,
      });
    }
  if (charge.disputed !== false)
    for await (const dispute of stripe.disputes.list({
      charge: charge.id,
      limit: 100,
    })) {
      for (const balanceTransaction of dispute.balance_transactions)
        evidence.push({
          provider: "stripe",
          externalId: `${balanceTransaction.id}:${suffix}`,
          kind: balanceTransaction.amount < 0 ? "dispute" : "recovery",
          amount: share(Math.abs(balanceTransaction.amount)),
          occurredAt: instant(balanceTransaction.created),
          status: "confirmed",
          paymentReference: charge.id,
          sourceReference: dispute.id,
        });
    }
  return evidence;
}

async function invoiceEvidence(stripe: Stripe, invoice: Stripe.Invoice) {
  if (invoice.currency !== "usd")
    throw new Error(
      "Unsupported invoice currency; reconcile currency before continuing",
    );
  if (invoice.livemode !== (process.env.REVENUE_STRIPE_LIVEMODE !== "false"))
    throw new Error("Stripe mode does not match configured revenue mode");
  const lines: Stripe.InvoiceLineItem[] = [];
  if (invoice.lines && !invoice.lines.has_more)
    lines.push(...invoice.lines.data);
  else
    for await (const line of stripe.invoices.listLineItems(invoice.id, {
      limit: 100,
    }))
      lines.push(line);
  const classification = invoiceClassification(invoice, lines);
  const evidence: Omit<EntryInput, "invoiceId">[] = [];
  const notes: Stripe.CreditNote[] = [];
  for await (const note of stripe.creditNotes.list({
    invoice: invoice.id,
    limit: 100,
  }))
    notes.push(note);
  for (const note of notes) {
    evidence.push({
      provider: "stripe",
      externalId: note.id,
      kind: "credit",
      amount: note.total,
      occurredAt: instant(note.created),
      status: "confirmed",
      paymentReference: note.id,
      sourceReference: note.number,
    });
    if (note.status === "void") {
      if (!note.voided_at)
        throw new Error("Voided credit is missing its reversal date");
      evidence.push({
        provider: "stripe",
        externalId: `${note.id}:void`,
        kind: "credit_reversal",
        amount: note.total,
        occurredAt: instant(note.voided_at),
        status: "confirmed",
        paymentReference: note.id,
        sourceReference: note.number,
      });
    }
  }
  for await (const payment of stripe.invoicePayments.list({
    invoice: invoice.id,
    limit: 100,
  })) {
    const amount = payment.amount_paid || 0;
    if (payment.payment.type === "payment_record") {
      if (amount > 0)
        classification.reason =
          "Payment recorded outside Stripe needs separate collection evidence";
      continue;
    }
    let chargeId = objectId(payment.payment.charge),
      intentId = objectId(payment.payment.payment_intent);
    let expandedCharge: Stripe.Charge | null = null;
    if (intentId) {
      const intent = await stripe.paymentIntents.retrieve(intentId, {
        expand: ["latest_charge.balance_transaction"],
      });
      chargeId = objectId(intent.latest_charge);
      if (
        typeof intent.latest_charge === "object" &&
        intent.latest_charge &&
        typeof intent.latest_charge.balance_transaction === "object"
      )
        expandedCharge = intent.latest_charge;
    }
    if (!chargeId) continue;
    const charge =
      expandedCharge ||
      (await stripe.charges.retrieve(chargeId, {
        expand: ["balance_transaction"],
      }));
    const balance =
      typeof charge.balance_transaction === "object"
        ? charge.balance_transaction
        : null;
    const succeeded =
      payment.status === "paid" &&
      charge.status === "succeeded" &&
      charge.paid &&
      charge.captured &&
      Boolean(balance);
    if (amount > charge.amount_captured)
      throw new Error("Invoice allocation exceeds captured payment");
    evidence.push({
      provider: "stripe",
      externalId: payment.id,
      kind: "payment",
      amount: succeeded ? amount : payment.amount_requested,
      occurredAt: instant(
        balance?.created ||
          payment.status_transitions.paid_at ||
          charge.created,
      ),
      status: succeeded
        ? "confirmed"
        : charge.status === "failed"
          ? "failed"
          : "pending",
      paymentReference: charge.id,
      sourceReference: charge.id,
    });
    if (!succeeded) continue;
    const shared: { id: string; amount: number }[] = [];
    if (intentId)
      for await (const p of stripe.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: intentId },
        status: "paid",
        limit: 100,
      }))
        shared.push({ id: p.id, amount: p.amount_paid || 0 });
    else shared.push({ id: payment.id, amount });
    const share = (value: number) =>
      apportioned(value, shared, charge.amount_captured).get(payment.id) || 0;
    evidence.push(
      ...(await chargeAdjustments(stripe, charge, share, payment.id)),
    );
  }
  if (
    invoice.amount_paid > 0 &&
    !evidence.some((e) => e.kind === "payment" && e.status === "confirmed")
  )
    classification.reason =
      "Invoice is settled without a verified Stripe cash payment; review balance credits or external payment evidence";
  if (classification.reason) classification.classification = "review";
  return { classification, evidence };
}

export async function syncStripeRevenue(
  stripe = revenueStripe(),
  onProgress?: () => void,
) {
  const lock = await db.connect();
  const acquired = (
    await lock.query("SELECT pg_try_advisory_lock(17304569) locked")
  ).rows[0].locked;
  if (!acquired) {
    lock.release();
    throw new HttpError(409, "A Stripe sync is already running.");
  }
  const runId = randomUUID();
  let count = 0;
  let phase = "account verification";
  try {
    await db.query(
      "INSERT INTO revenue_sync_runs(id,status) VALUES($1,'running')",
      [runId],
    );
    const account = await stripe.accounts.retrieve(null);
    if (account.id !== process.env.REVENUE_STRIPE_ACCOUNT_ID)
      throw new Error("Stripe account mismatch");
    if (
      (
        await db.query(
          "SELECT 1 FROM revenue_sync_runs WHERE source_account IS NOT NULL AND source_account<>$1 LIMIT 1",
          [account.id],
        )
      ).rowCount
    )
      throw new Error(
        "Existing revenue history belongs to another Stripe account",
      );
    // Under the exclusive import lock a previous unfinished run is abandoned.
    await lock.query(
      "UPDATE revenue_sync_runs SET status='failed',completed_at=now(),error='Interrupted before completion' WHERE status='running' AND id<>$1 AND source_account=$2",
      [runId, account.id],
    );
    await db.query(
      "UPDATE revenue_sync_runs SET source_account=$2 WHERE id=$1",
      [runId, account.id],
    );
    const customers = new Set<string>(
      (
        await db.query(
          "SELECT external_id FROM revenue_links WHERE provider='stripe' ORDER BY external_id",
        )
      ).rows.map((row) => row.external_id),
    );
    if (!customers.size)
      throw new HttpError(503, "Link billing customers before syncing Stripe.");
    // A shared Stripe account may contain other businesses. Only linked customers
    // belong in this ledger; include their older invoices for late cash/adjustments.
    async function* linkedInvoices() {
      for (const customer of customers)
        for await (const invoice of stripe.invoices.list({
          customer,
          limit: 100,
        })) {
          if (objectId(invoice.customer) !== customer)
            throw new Error("Unexpected invoice customer");
          yield invoice;
        }
    }
    async function syncInvoice(invoice: Stripe.Invoice) {
      if (++count > 100000)
        throw new Error(
          "Invoice limit exceeded; use a partitioned historical import",
        );
      const customer = objectId(invoice.customer);
      if (!customer) throw new Error("Invoice customer identity unavailable");
      const { classification: c, evidence } = await invoiceEvidence(
        stripe,
        invoice,
      );
      await transaction(async (tx) => {
        const row = (
          await tx.query(
            `INSERT INTO revenue_invoices(id,provider,external_id,customer_id,currency,issued_at,service_start,service_end,total_cents,remaining_cents,recurring_cents,classification,status,reference,review_reason)
          VALUES($1,'stripe',$2,$3,'usd',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT(provider,external_id) DO UPDATE SET total_cents=$7,remaining_cents=$8,status=$11,reference=$12,review_reason=$13,
          recurring_cents=CASE WHEN revenue_invoices.reviewed THEN LEAST(revenue_invoices.recurring_cents,$7) ELSE $9 END,
          classification=CASE WHEN revenue_invoices.reviewed THEN revenue_invoices.classification ELSE $10 END,
          service_start=CASE WHEN revenue_invoices.reviewed THEN revenue_invoices.service_start ELSE $5 END,
          service_end=CASE WHEN revenue_invoices.reviewed THEN revenue_invoices.service_end ELSE $6 END,updated_at=now() RETURNING id`,
            [
              randomUUID(),
              invoice.id,
              customer,
              instant(
                invoice.status_transitions.finalized_at || invoice.created,
              ),
              c.serviceStart,
              c.serviceEnd,
              Math.max(0, invoice.total),
              invoice.amount_remaining,
              c.recurringCents,
              c.classification,
              invoice.status || "draft",
              invoice.number || invoice.id,
              c.reason,
            ],
          )
        ).rows[0];
        await tx.query(
          "UPDATE revenue_entries SET status='void' WHERE provider='stripe' AND invoice_id=$1 AND NOT (external_id=ANY($2::text[]))",
          [row.id, evidence.map((e) => e.externalId)],
        );
        for (const entry of evidence)
          await putEntry(tx, { ...entry, invoiceId: row.id });
      });
      await db.query("UPDATE revenue_sync_runs SET invoices=$2 WHERE id=$1", [
        runId,
        count,
      ]);
      onProgress?.();
    }
    let batch: Stripe.Invoice[] = [];
    const flush = async () => {
      const results = await Promise.allSettled(batch.map(syncInvoice));
      batch = [];
      const failure = results.find((r) => r.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    };
    phase = "invoice import";
    for await (const invoice of linkedInvoices()) {
      batch.push(invoice);
      if (batch.length === 8) await flush();
    }
    if (batch.length) await flush();
    phase = "receipt reconciliation";
    await syncStandaloneStripeReceipts(stripe, [...customers], onProgress);
    phase = "balance reconciliation";
    // Manual balance adjustments are credits too; credit-note balance entries are
    // excluded here because the credit note itself is already recorded above.
    for (const customer of customers)
      for await (const balance of stripe.customers.listBalanceTransactions(
        customer,
        { limit: 100 },
      )) {
        onProgress?.();
        if (balance.type !== "adjustment") continue;
        if (balance.currency !== "usd")
          throw new Error("Unsupported balance credit currency");
        await db.query(
          `INSERT INTO revenue_customer_credits(external_id,customer_id,amount_cents,occurred_at,reference) VALUES($1,$2,$3,$4,$5) ON CONFLICT(external_id) DO UPDATE SET amount_cents=$3`,
          [
            balance.id,
            customer,
            -balance.amount,
            instant(balance.created),
            balance.id,
          ],
        );
      }
    await db.query(
      "UPDATE revenue_sync_runs SET status='completed',completed_at=now(),invoices=$2 WHERE id=$1",
      [runId, count],
    );
    return { runId, invoices: count };
  } catch (error) {
    await db.query(
      "UPDATE revenue_sync_runs SET status='failed',completed_at=now(),error=$2 WHERE id=$1",
      [
        runId,
        error instanceof HttpError
          ? error.message
          : `Stripe sync incomplete during ${phase}. Check source access, currency, account and mode.`,
      ],
    );
    throw error;
  } finally {
    await lock.query("SELECT pg_advisory_unlock(17304569)");
    lock.release();
  }
}

export async function stripeRevenueWebhook(request: Request) {
  const secret = process.env.REVENUE_STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, "Stripe receiver is not configured.");
  let event: Stripe.Event;
  try {
    event = revenueStripe().webhooks.constructEvent(
      await boundedText(request),
      request.headers.get("stripe-signature") || "",
      secret,
    );
  } catch {
    throw new HttpError(400, "Invalid Stripe signature.");
  }
  if (
    event.account ||
    event.livemode !== (process.env.REVENUE_STRIPE_LIVEMODE !== "false")
  )
    throw new HttpError(400, "Unexpected Stripe event account or mode.");
  if (
    !/^(invoice\.|invoice_payment\.|credit_note\.|charge\.|refund\.|customer\.updated)/.test(
      event.type,
    )
  )
    return Response.json({ received: true });
  await transaction(async (tx) => {
    const saved = await tx.query(
      "INSERT INTO webhook_events(provider,event_key) VALUES('revenue_stripe',$1) ON CONFLICT DO NOTHING RETURNING event_key",
      [event.id],
    );
    if (saved.rowCount) {
      await tx.query("SELECT pg_advisory_xact_lock(17304570)");
      if (
        !(
          await tx.query(
            "SELECT 1 FROM jobs WHERE kind='revenue_stripe_sync' AND status='pending'",
          )
        ).rowCount
      )
        await enqueue(
          tx,
          "revenue_stripe_sync",
          {},
          `revenue-stripe:${event.id}`,
        );
    }
  });
  return Response.json({ received: true });
}

// Captured money can exist without an invoice (setup, catch-up, or standalone
// subscription payments). Keep it as a receipt, never invent an invoice/sale.
export async function syncStandaloneStripeReceipts(
  stripe: Stripe,
  customers: string[],
  onProgress?: () => void,
) {
  const allocated = new Map<string, { id: string; amount: number }[]>();
  for (const row of (
    await db.query(
      "SELECT payment_reference,external_id,amount_cents FROM revenue_entries WHERE provider='stripe' AND invoice_id IS NOT NULL AND kind='payment' AND status='confirmed'",
    )
  ).rows) {
    const list = allocated.get(row.payment_reference) || [];
    list.push({ id: row.external_id, amount: row.amount_cents });
    allocated.set(row.payment_reference, list);
  }
  const known = new Set(
    (await db.query("SELECT charge_id FROM revenue_stripe_receipts")).rows.map(
      (r) => r.charge_id,
    ),
  );
  for (const customer of customers)
    for await (const charge of stripe.charges.list({
      customer,
      limit: 100,
      expand: ["data.balance_transaction"],
    })) {
      onProgress?.();
      if (objectId(charge.customer) !== customer)
        throw new Error("Unexpected charge customer");
      const balance =
        typeof charge.balance_transaction === "object"
          ? charge.balance_transaction
          : null;
      if (
        !charge.paid ||
        !charge.captured ||
        charge.status !== "succeeded" ||
        !balance ||
        !charge.amount_captured
      ) {
        if (known.has(charge.id))
          throw new Error(
            "Previously confirmed receipt needs source reconciliation",
          );
        continue;
      }
      let shares = allocated.get(charge.id) || [];
      let applied = shares.reduce((s, p) => s + p.amount, 0);
      if (applied === charge.amount_captured && !known.has(charge.id)) continue;
      const intent = objectId(charge.payment_intent);
      if (intent) {
        const sourceShares = [];
        for await (const p of stripe.invoicePayments.list({
          payment: { type: "payment_intent", payment_intent: intent },
          status: "paid",
          limit: 100,
        }))
          sourceShares.push({ id: p.id, amount: p.amount_paid || 0 });
        if (sourceShares.reduce((s, p) => s + p.amount, 0) !== applied)
          throw new Error("Charge allocations do not match imported invoices");
        shares = sourceShares;
      }
      if (applied > charge.amount_captured)
        throw new Error("Invoice allocations exceed captured receipt");
      if (
        charge.currency !== "usd" ||
        charge.livemode !== (process.env.REVENUE_STRIPE_LIVEMODE !== "false")
      )
        throw new Error("Unexpected receipt currency or mode");
      const remaining = charge.amount_captured - applied;
      const share = (amount: number) =>
        apportioned(amount, shares, charge.amount_captured).get(
          "~unallocated",
        ) || 0;
      const adjustments = remaining
        ? await chargeAdjustments(
            stripe,
            charge,
            share,
            `${charge.id}:unallocated`,
          )
        : [];
      await transaction(async (tx) => {
        await tx.query(
          `INSERT INTO revenue_stripe_receipts(charge_id,customer_id,currency,captured_cents,unallocated_cents,occurred_at,reference) VALUES($1,$2,'usd',$3,$4,$5,$6)
      ON CONFLICT(charge_id) DO UPDATE SET captured_cents=$3,unallocated_cents=$4,occurred_at=$5,reference=$6,recurring_cents=LEAST(revenue_stripe_receipts.recurring_cents,$4),updated_at=now()`,
          [
            charge.id,
            customer,
            charge.amount_captured,
            remaining,
            instant(balance.created),
            charge.description || charge.id,
          ],
        );
        await tx.query(
          "UPDATE revenue_entries SET status='void' WHERE stripe_receipt_id=$1",
          [charge.id],
        );
        if (remaining) {
          await putEntry(tx, {
            provider: "stripe",
            externalId: `${charge.id}:unallocated`,
            stripeReceiptId: charge.id,
            kind: "payment",
            amount: remaining,
            occurredAt: instant(balance.created),
            status: "confirmed",
            paymentReference: charge.id,
            sourceReference: charge.id,
          });
          for (const entry of adjustments)
            await putEntry(tx, { ...entry, stripeReceiptId: charge.id });
        }
      });
    }
}
