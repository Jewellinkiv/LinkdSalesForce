import { z } from "zod";
import { randomUUID } from "node:crypto";
import { db, transaction, type Connection } from "./db";
import { HttpError } from "./auth";
import { requireFinanceOwner } from "./revenue-access";
import { loadEntries, revenueReport } from "./revenue-reports";
import { monthInput } from "./revenue-ledger";
import {
  recurringCash,
  reportingMonth,
  type RevenueEntry,
} from "../lib/revenue";
import type { User } from "../lib/types";

export const planInput = z
  .object({
    userId: z.uuid(),
    kind: z.enum(["sales", "operations"]),
    effectiveMonth: monthInput,
    cohortStart: z.iso.date().default("2026-01-01"),
    firstMonthBps: z.number().int().min(0).max(10000).default(10000),
    residualBps: z.number().int().min(0).max(10000).default(500),
    bonusCents: z.number().int().min(0).max(100000000).nullable().default(null),
  })
  .strict();
type Plan = {
  id: string;
  user_id: string;
  kind: "sales" | "operations";
  effective_month: string;
  cohort_start: string;
  first_month_bps: number;
  residual_bps: number;
  bonus_cents: number | null;
};
export type CompensationLine = {
  source: string;
  company: string;
  basis: number;
  rateBps: number;
  amount: number;
  kind: string;
};
// First-month status follows the SERVICE month. A late first payment never
// becomes a residual merely because it was collected in the next calendar month.
export function salesLines(entries: RevenueEntry[], plans: Plan[]) {
  const lines: CompensationLine[] = [];
  const held: string[] = [];
  for (const e of entries) {
    const basis = recurringCash(e);
    if (!basis) continue;
    if (
      !e.verified ||
      !e.sold_on ||
      !e.first_service_on ||
      !e.service_start ||
      !e.service_end ||
      !e.active_from
    ) {
      held.push(e.id);
      continue;
    }
    const serviceMonth = e.service_start.slice(0, 7);
    const plan = plans
      .filter(
        (p) =>
          p.kind === "sales" &&
          (p.user_id === e.seller_id || e.seller_ids?.includes(p.user_id)) &&
          p.effective_month <= serviceMonth,
      )
      .sort((a, b) => b.effective_month.localeCompare(a.effective_month))[0];
    if (!plan || e.sold_on < plan.cohort_start) continue;
    const days =
      (Date.parse(e.service_end) - Date.parse(e.service_start)) / 86400000;
    // Annual/multi-period payments need an explicit monthly allocation before
    // compensation; never pay an entire year as a first month's commission.
    if (days < 1 || days > 32) {
      held.push(e.id);
      continue;
    }
    if (
      e.service_start < e.active_from ||
      (e.active_until && e.service_start > e.active_until)
    )
      continue;
    if (serviceMonth < e.first_service_on.slice(0, 7)) {
      held.push(e.id);
      continue;
    }
    const first = serviceMonth === e.first_service_on.slice(0, 7),
      rate = first ? plan.first_month_bps : plan.residual_bps;
    lines.push({
      source: e.id,
      company: e.company_name || "Unmatched account",
      basis,
      rateBps: rate,
      amount: Math.round((basis * rate) / 10000),
      kind: first ? "first month" : "residual",
    });
  }
  return { lines, held };
}
export async function compensationPreview(
  month: string,
  userId: string,
  owner: User,
  connection: Connection = db,
) {
  requireFinanceOwner(owner);
  monthInput.parse(month);
  z.uuid().parse(userId);
  const [plansResult, entries, report, adjustments, statement] =
    await Promise.all([
      connection.query(
        "SELECT *,cohort_start::text FROM private_compensation_plans WHERE user_id=$1 ORDER BY effective_month DESC",
        [userId],
      ),
      loadEntries(month, month, connection),
      revenueReport(month, owner, "all", "either", "all", connection),
      connection.query(
        "SELECT id,amount_cents,reason,source_statement_id FROM private_compensation_adjustments WHERE user_id=$1 AND month=$2",
        [userId, month],
      ),
      connection.query(
        `SELECT s.*,COALESCE((SELECT sum(amount_cents)::int FROM private_compensation_payouts WHERE statement_id=s.id),0) paid_cents,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'amount',p.amount_cents,'paidOn',p.paid_on::text,'reference',p.reference) ORDER BY p.paid_on,p.created_at) FROM private_compensation_payouts p WHERE p.statement_id=s.id),'[]'::jsonb) payouts
        FROM private_compensation_statements s WHERE user_id=$1 AND month=$2`,
        [userId, month],
      ),
    ]);
  const plans = plansResult.rows as Plan[],
    currentPlan = plans.find((p) => p.effective_month <= month);
  const { lines, held } = salesLines(
    entries.filter(
      (e) => e.seller_id === userId || e.seller_ids?.includes(userId),
    ),
    plans,
  );
  const warnings: string[] = [];
  if (!currentPlan) warnings.push("No effective compensation plan.");
  if (currentPlan?.kind === "operations") {
    lines.length = 0;
    held.length = 0;
    if (currentPlan.bonus_cents === null)
      warnings.push("Set the fixed bonus amount before finalizing.");
    else
      lines.push({
        source: "monthly-growth",
        company: "Company-wide",
        basis: report.growth.change,
        rateBps: 0,
        amount: report.growth.change > 0 ? currentPlan.bonus_cents : 0,
        kind: "growth bonus",
      });
  }
  if (held.length)
    warnings.push(
      `${held.length} payment allocations need verified service dates or monthly allocation.`,
    );
  if (
    report.reconciliation.unmappedInvoices ||
    report.reconciliation.reviewInvoices
  )
    warnings.push(
      "Resolve unmatched billing customers and unclassified invoices.",
    );
  if (report.reconciliation.unallocatedChecks)
    warnings.push("Allocate all outstanding RJO check amounts.");
  if (report.reconciliation.receiptReviewCount)
    warnings.push(
      "Classify standalone Stripe receipts before finalizing recurring cash.",
    );
  if (report.reconciliation.pendingChecks)
    warnings.push("Verify outstanding RJO remittances and check clearing.");
  if (report.reconciliation.unverifiedAccounts)
    warnings.push(
      "Verify account history so missing sales attribution cannot omit eligible accounts.",
    );
  if (
    !report.reconciliation.lastSync ||
    report.reconciliation.syncStatus !== "completed"
  )
    warnings.push(
      "Complete a successful Stripe history sync before finalizing.",
    );
  if (month >= reportingMonth())
    warnings.push("Only completed months can be finalized.");
  for (const a of adjustments.rows)
    lines.push({
      source: a.id,
      company: a.reason,
      basis: a.amount_cents,
      rateBps: 0,
      amount: a.amount_cents,
      kind: "adjustment",
    });
  const total = lines.reduce((s, l) => s + l.amount, 0);
  return {
    month,
    userId,
    currentPlan: currentPlan || null,
    lines,
    total,
    warnings,
    held,
    growth: report.growth,
    sourceStatus: report.reconciliation,
    statement: statement.rows[0] || null,
    changeSinceFinalized: statement.rows[0]
      ? total - statement.rows[0].total_cents
      : null,
  };
}
// Acquire the per-person lock before the repeatable-read snapshot starts, so a
// concurrent plan edit or adjustment cannot be omitted after its lock is released.
async function statementSnapshot<T>(
  userId: string,
  fn: (connection: Connection) => Promise<T>,
) {
  const connection = await db.connect();
  let locked = false;
  try {
    await connection.query("SELECT pg_advisory_lock(hashtext($1))", [userId]);
    locked = true;
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const result = await fn(connection);
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    await connection.query("ROLLBACK");
    throw error;
  } finally {
    if (locked)
      await connection.query("SELECT pg_advisory_unlock(hashtext($1))", [
        userId,
      ]);
    connection.release();
  }
}

export async function compensationRoute(
  path: string,
  request: Request,
  body: unknown,
  user: User,
): Promise<Response | null> {
  if (!path.startsWith("owner/")) return null;
  requireFinanceOwner(user);
  const json = (data: unknown) =>
    Response.json(data, { headers: { "Cache-Control": "private, no-store" } });
  const input = body as Record<string, unknown>,
    url = new URL(request.url);
  if (request.method === "GET" && path === "owner/compensation")
    return json(
      await compensationPreview(
        monthInput.parse(url.searchParams.get("month")),
        z.uuid().parse(url.searchParams.get("userId")),
        user,
      ),
    );
  if (request.method === "GET" && path === "owner/plans")
    return json({
      plans: (
        await db.query(
          "SELECT *,cohort_start::text FROM private_compensation_plans ORDER BY effective_month DESC",
        )
      ).rows,
      users: (await db.query("SELECT id,name,email FROM users ORDER BY name"))
        .rows,
      defaults: { firstMonthBps: 10000, residualBps: 500 },
    });
  if (request.method !== "POST") throw new HttpError(404, "Route not found.");
  if (path === "owner/plan") {
    const p = planInput.parse(body);
    await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.userId]);
      if (
        (
          await tx.query(
            "SELECT 1 FROM private_compensation_statements WHERE user_id=$1 AND month >= $2",
            [p.userId, p.effectiveMonth],
          )
        ).rowCount
      )
        throw new HttpError(
          409,
          "A finalized statement uses this policy period. Add a later effective version.",
        );
      await tx.query(
        `INSERT INTO private_compensation_plans(id,user_id,kind,effective_month,cohort_start,first_month_bps,residual_bps,bonus_cents,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(user_id,effective_month) DO UPDATE SET kind=$3,cohort_start=$5,first_month_bps=$6,residual_bps=$7,bonus_cents=$8`,
        [
          randomUUID(),
          p.userId,
          p.kind,
          p.effectiveMonth,
          p.cohortStart,
          p.firstMonthBps,
          p.residualBps,
          p.bonusCents,
          user.id,
        ],
      );
    });
  } else if (path === "owner/finalize") {
    const p = z
      .object({
        userId: z.uuid(),
        month: monthInput,
        note: z.string().trim().min(10).max(2000),
      })
      .strict()
      .parse(body);
    await statementSnapshot(p.userId, async (tx) => {
      const preview = await compensationPreview(p.month, p.userId, user, tx);
      if (preview.statement)
        throw new HttpError(409, "This month is already finalized.");
      if (preview.warnings.length)
        throw new HttpError(409, preview.warnings.join(" "));
      await tx.query(
        "INSERT INTO private_compensation_statements(id,user_id,month,total_cents,snapshot,reconciliation_note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          randomUUID(),
          p.userId,
          p.month,
          preview.total,
          JSON.stringify(preview),
          p.note,
          user.id,
        ],
      );
    });
  } else if (path === "owner/payout") {
    const p = z
      .object({
        statementId: z.uuid(),
        amountCents: z.number().int().positive(),
        paidOn: z.iso.date(),
        reference: z.string().trim().min(3).max(200),
      })
      .strict()
      .parse(body);
    await transaction(async (tx) => {
      const s = (
        await tx.query(
          "SELECT * FROM private_compensation_statements WHERE id=$1 FOR UPDATE",
          [p.statementId],
        )
      ).rows[0];
      if (!s) throw new HttpError(404, "Statement not found.");
      const paid = Number(
        (
          await tx.query(
            "SELECT COALESCE(sum(amount_cents),0) amount FROM private_compensation_payouts WHERE statement_id=$1",
            [s.id],
          )
        ).rows[0].amount,
      );
      if (paid + p.amountCents > s.total_cents)
        throw new HttpError(
          409,
          "Payment exceeds the remaining statement balance.",
        );
      await tx.query(
        "INSERT INTO private_compensation_payouts(id,statement_id,amount_cents,paid_on,reference,created_by) VALUES($1,$2,$3,$4,$5,$6)",
        [
          randomUUID(),
          p.statementId,
          p.amountCents,
          p.paidOn,
          p.reference,
          user.id,
        ],
      );
    });
  } else if (path === "owner/adjustment") {
    const p = z
      .object({
        requestId: z.uuid().optional(),
        userId: z.uuid(),
        month: monthInput,
        amountCents: z.number().int().min(-100000000).max(100000000),
        reason: z.string().trim().min(10).max(2000),
        sourceStatementId: z.uuid().nullable(),
      })
      .strict()
      .parse(body);
    await transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.userId]);
      const adjustmentId = p.requestId || randomUUID();
      const prior = (
        await tx.query(
          "SELECT * FROM private_compensation_adjustments WHERE id=$1",
          [adjustmentId],
        )
      ).rows[0];
      if (prior) {
        if (
          prior.user_id !== p.userId ||
          prior.month !== p.month ||
          prior.amount_cents !== p.amountCents ||
          prior.reason !== p.reason ||
          prior.source_statement_id !== p.sourceStatementId ||
          prior.created_by !== user.id
        )
          throw new HttpError(
            409,
            "This adjustment request was already saved with different values. Refresh before making another adjustment.",
          );
        return;
      }
      if (
        (
          await tx.query(
            "SELECT 1 FROM private_compensation_statements WHERE user_id=$1 AND month=$2",
            [p.userId, p.month],
          )
        ).rowCount
      )
        throw new HttpError(
          409,
          "This month is finalized. Post a correction to an open month.",
        );
      if (
        p.sourceStatementId &&
        !(
          await tx.query(
            "SELECT 1 FROM private_compensation_statements WHERE id=$1 AND user_id=$2",
            [p.sourceStatementId, p.userId],
          )
        ).rowCount
      )
        throw new HttpError(400, "Source statement belongs to another person.");
      await tx.query(
        "INSERT INTO private_compensation_adjustments(id,user_id,month,amount_cents,reason,source_statement_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          adjustmentId,
          p.userId,
          p.month,
          p.amountCents,
          p.reason,
          p.sourceStatementId,
          user.id,
        ],
      );
    });
  } else throw new HttpError(404, "Route not found.");
  return json({ ok: true });
}
