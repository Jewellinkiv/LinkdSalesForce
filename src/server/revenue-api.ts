import { assignActiveManagers } from "./account-managers";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { db, transaction } from "./db";
import { requireRole, HttpError } from "./auth";
import { isFinanceOwner } from "./revenue-access";
import * as ledger from "./revenue-ledger";
import { revenueReport } from "./revenue-reports";
import { enqueue } from "./domain";
import type { User } from "../lib/types";

export async function revenueRoute(
  path: string,
  request: Request,
  body: unknown,
  user: User,
): Promise<Response | null> {
  if (!path.startsWith("revenue/")) return null;
  const json = (data: unknown) =>
      Response.json(data, {
        headers: { "Cache-Control": "private, no-store" },
      }),
    url = new URL(request.url);
  if (request.method === "GET" && path === "revenue/access")
    return json({
      manage: user.role === "admin",
      global: user.role !== "sales",
      owner: isFinanceOwner(user),
    });
  if (request.method === "GET" && path === "revenue/report")
    return json(
      await revenueReport(
        ledger.reportPeriodInput.parse(url.searchParams.get("month")),
        user,
        url.searchParams.getAll("owners").length
          ? url.searchParams.getAll("owners")
          : url.searchParams.get("owner") || "all",
        url.searchParams.get("relationship") || "either",
        url.searchParams.get("cohort") || "all",
      ),
    );
  requireRole(user, ["admin"]);
  if (request.method === "GET" && path === "revenue/manage")
    return json(
      await ledger.billingManagement(
        z
          .string()
          .max(200)
          .parse(url.searchParams.get("search") || ""),
      ),
    );
  if (request.method !== "POST") throw new HttpError(404, "Route not found.");
  const input = body as Record<string, unknown>;
  if (path === "revenue/manager-preview" || path === "revenue/manager-apply")
    return json(
      await assignActiveManagers(user, body, path === "revenue/manager-apply"),
    );
  if (path === "revenue/account")
    await transaction((tx) =>
      ledger.saveProfile(tx, ledger.profileInput.parse(body), user),
    );
  else if (path === "revenue/link")
    await transaction((tx) =>
      ledger.saveLink(tx, ledger.linkInput.parse(body), user),
    );
  else if (path === "revenue/rjo-invoice")
    return json({
      id: await transaction((tx) =>
        ledger.addRjoInvoice(tx, ledger.rjoInvoiceInput.parse(body), user),
      ),
    });
  else if (path === "revenue/check")
    return json({
      id: await transaction((tx) =>
        ledger.addCheck(tx, ledger.checkInput.parse(body), user),
      ),
    });
  else if (path === "revenue/check-status")
    await transaction((tx) =>
      ledger.updateCheck(tx, ledger.checkStatusInput.parse(body), user),
    );
  else if (path === "revenue/remittance-check") {
    const p = z
      .object({ externalId: z.string().min(1).max(200), checkId: z.uuid() })
      .strict()
      .parse(body);
    await transaction(async (tx) => {
      const r = (
        await tx.query(
          "SELECT * FROM revenue_remittances WHERE external_id=$1 FOR UPDATE",
          [p.externalId],
        )
      ).rows[0];
      const c = (
        await tx.query("SELECT * FROM revenue_checks WHERE id=$1 FOR UPDATE", [
          p.checkId,
        ])
      ).rows[0];
      if (!r || !c || r.amount_cents !== c.amount_cents || c.returned_on)
        throw new HttpError(
          400,
          "Choose a non-returned check matching the remittance total.",
        );
      if (r.check_id && r.check_id !== c.id)
        throw new HttpError(409, "This remittance already has a check.");
      await tx.query(
        "UPDATE revenue_remittances SET check_id=$2 WHERE external_id=$1",
        [p.externalId, p.checkId],
      );
      await ledger.audit(tx, user, "remittance-check", p.externalId, p);
    });
  } else if (path === "revenue/allocate")
    await transaction((tx) =>
      ledger.allocateCheck(tx, ledger.allocationInput.parse(body), user),
    );
  else if (
    path === "revenue/history-preview" ||
    path === "revenue/history-apply"
  )
    return json(
      await ledger.importHistory(
        ledger.historyInput.parse(input.history),
        user,
        path.endsWith("apply"),
        typeof input.fingerprint === "string" ? input.fingerprint : undefined,
      ),
    );
  else if (path === "revenue/stripe-sync") {
    if (
      !process.env.REVENUE_STRIPE_SECRET_KEY ||
      !process.env.REVENUE_STRIPE_ACCOUNT_ID
    )
      throw new HttpError(
        503,
        "Configure the Stripe revenue connection first.",
      );
    await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(17304570)");
      if (
        !(
          await tx.query(
            "SELECT 1 FROM jobs WHERE kind='revenue_stripe_sync' AND status IN ('pending','running')",
          )
        ).rowCount
      )
        await enqueue(
          tx,
          "revenue_stripe_sync",
          {},
          `revenue-stripe:manual:${randomUUID()}`,
        );
    });
    return json({ ok: true, queued: true });
  } else if (path === "revenue/receipt-review") {
    const p = z
      .object({
        id: z.string().regex(/^(ch|py)_[A-Za-z0-9]+$/),
        classification: z.enum(["recurring", "other"]),
        recurringCents: z.number().int().min(0),
        serviceStart: z.iso.date().nullable(),
        serviceEnd: z.iso.date().nullable(),
        reason: z.string().trim().min(10).max(1000),
      })
      .strict()
      .parse(body);
    if (
      (p.classification === "recurring" &&
        (!p.serviceStart || !p.serviceEnd || p.serviceEnd <= p.serviceStart)) ||
      (p.classification === "other" && p.recurringCents !== 0)
    )
      throw new HttpError(
        400,
        "Check the service period and recurring amount.",
      );
    await transaction(async (tx) => {
      const prior = (
        await tx.query(
          "SELECT * FROM revenue_stripe_receipts WHERE charge_id=$1 FOR UPDATE",
          [p.id],
        )
      ).rows[0];
      if (!prior || p.recurringCents > prior.unallocated_cents)
        throw new HttpError(
          400,
          "Recurring amount exceeds the unallocated receipt.",
        );
      await tx.query(
        "UPDATE revenue_stripe_receipts SET classification=$2,recurring_cents=$3,service_start=$4,service_end=$5,reviewed=true,review_reason=$6 WHERE charge_id=$1",
        [
          p.id,
          p.classification,
          p.recurringCents,
          p.serviceStart,
          p.serviceEnd,
          p.reason,
        ],
      );
      await ledger.audit(tx, user, "receipt-review", p.id, {
        previous: prior,
        next: p,
      });
    });
  } else if (path === "revenue/invoice-review") {
    const p = z
      .object({
        id: z.uuid(),
        classification: z.enum(["recurring", "other"]),
        recurringCents: z.number().int().min(0),
        serviceStart: z.iso.date(),
        serviceEnd: z.iso.date(),
        reason: z.string().trim().min(10).max(1000),
      })
      .strict()
      .parse(body);
    if (
      p.serviceEnd <= p.serviceStart ||
      (p.classification === "other" && p.recurringCents !== 0)
    )
      throw new HttpError(400, "Check service period and recurring amount.");
    await transaction(async (tx) => {
      const invoice = (
        await tx.query(
          "SELECT * FROM revenue_invoices WHERE id=$1 FOR UPDATE",
          [p.id],
        )
      ).rows[0];
      if (!invoice || p.recurringCents > invoice.total_cents)
        throw new HttpError(400, "Recurring amount exceeds this invoice.");
      await tx.query(
        "UPDATE revenue_invoices SET classification=$2,recurring_cents=$3,service_start=$4,service_end=$5,reviewed=true WHERE id=$1",
        [
          p.id,
          p.classification,
          p.recurringCents,
          p.serviceStart,
          p.serviceEnd,
        ],
      );
      await ledger.audit(tx, user, "invoice-review", p.id, {
        previous: invoice,
        next: p,
      });
    });
  } else throw new HttpError(404, "Route not found.");
  return json({ ok: true });
}
