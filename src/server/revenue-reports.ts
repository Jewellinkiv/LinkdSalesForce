import { db, type Connection } from "./db";
import { z } from "zod";
import { HttpError } from "./auth";
import { reportPeriodInput, invoiceBalanceSql } from "./revenue-ledger";
import type { User } from "../lib/types";
import {
  priorMonth,
  reportingMonth,
  signedCash,
  recurringCash,
  type RevenueEntry,
  type RevenueReport,
  type RevenueRow,
} from "../lib/revenue";

export async function loadEntries(
  from: string,
  through: string,
  connection: Connection = db,
): Promise<RevenueEntry[]> {
  const regular = (
    await connection.query(
      `SELECT e.id,e.provider,e.external_id,e.kind,e.amount_cents,e.occurred_at::text,e.status,e.payment_reference,e.source_reference,
    i.external_id invoice_reference,i.service_start::text,i.service_end::text,i.classification,i.recurring_cents,i.total_cents,l.company_id,c.name company_name,
    a.seller_id,array_remove(ARRAY[a.seller_id] || COALESCE(a.shared_seller_ids,'{}'::uuid[]),NULL) seller_ids,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
    FROM revenue_entries e JOIN revenue_invoices i ON i.id=e.invoice_id LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id
    LEFT JOIN companies c ON c.id=l.company_id LEFT JOIN revenue_accounts a ON a.company_id=l.company_id
    WHERE e.occurred_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago'
    AND e.occurred_at < (($2||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago' ORDER BY e.occurred_at,e.id`,
      [from, through],
    )
  ).rows;
  const credits = (
    await connection.query(
      `SELECT b.external_id id,'stripe' provider,b.external_id,'credit_adjustment' kind,b.amount_cents,b.occurred_at::text,'confirmed' status,b.external_id payment_reference,b.reference source_reference,
    'Customer balance' invoice_reference,NULL::text service_start,NULL::text service_end,'other' classification,0 recurring_cents,0 total_cents,l.company_id,c.name company_name,
    a.seller_id,array_remove(ARRAY[a.seller_id] || COALESCE(a.shared_seller_ids,'{}'::uuid[]),NULL) seller_ids,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
    FROM revenue_customer_credits b LEFT JOIN revenue_links l ON l.provider='stripe' AND l.external_id=b.customer_id LEFT JOIN companies c ON c.id=l.company_id LEFT JOIN revenue_accounts a ON a.company_id=l.company_id
    WHERE b.occurred_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago' AND b.occurred_at < (($2||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago'`,
      [from, through],
    )
  ).rows;
  const receipts = (
    await connection.query(
      `SELECT e.id,e.provider,e.external_id,e.kind,e.amount_cents,e.occurred_at::text,e.status,e.payment_reference,e.source_reference,
    r.charge_id invoice_reference,r.service_start::text,r.service_end::text,r.classification,r.recurring_cents,r.unallocated_cents total_cents,l.company_id,c.name company_name,
    a.seller_id,array_remove(ARRAY[a.seller_id] || COALESCE(a.shared_seller_ids,'{}'::uuid[]),NULL) seller_ids,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
    FROM revenue_entries e JOIN revenue_stripe_receipts r ON r.charge_id=e.stripe_receipt_id LEFT JOIN revenue_links l ON l.provider='stripe' AND l.external_id=r.customer_id LEFT JOIN companies c ON c.id=l.company_id LEFT JOIN revenue_accounts a ON a.company_id=l.company_id
    WHERE e.occurred_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago' AND e.occurred_at < (($2||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago'`,
      [from, through],
    )
  ).rows;
  return [...regular, ...credits, ...receipts];
}
export async function revenueReport(
  month: string,
  user: User,
  owner: string | string[] = "all",
  relationship = "either",
  cohort = "all",
  connection: Connection = db,
): Promise<RevenueReport> {
  reportPeriodInput.parse(month);
  const yearly = month.length === 4;
  const start = yearly ? `${month}-01` : month,
    end = yearly ? `${month}-12` : month;
  const previousMonth = yearly ? String(Number(month) - 1) : priorMonth(month);
  const previousStart = yearly ? `${previousMonth}-01` : previousMonth;
  const currentMonth = reportingMonth();
  let owners: string[] | null =
    owner === "all"
      ? null
      : [...new Set(typeof owner === "string" ? [owner] : owner)];
  if (owners) {
    z.array(z.uuid()).min(1).max(100).parse(owners);
  }
  if (
    !["either", "sold", "managed"].includes(relationship) ||
    !["all", "2026"].includes(cohort)
  )
    throw new HttpError(400, "Invalid report filter.");
  if (user.role === "sales") {
    if (owners?.some((id) => id !== user.id))
      throw new HttpError(403, "Use your own account report.");
    owners = [user.id];
  }
  const [profiles, entries, invoices, reconcile, sync, checks, receiptReview] =
    await Promise.all([
      connection.query(`SELECT c.id company_id,c.name,c.owner_id,c.lifecycle,c.current_mrr_cents,a.seller_id,array_remove(ARRAY[a.seller_id] || COALESCE(a.shared_seller_ids,'{}'::uuid[]),NULL) seller_ids,(SELECT string_agg(u.name,', ' ORDER BY u.name) FROM users u WHERE u.id=ANY(array_remove(ARRAY[a.seller_id] || COALESCE(a.shared_seller_ids,'{}'::uuid[]),NULL))) seller_name,COALESCE(a.manager_id,c.owner_id) manager_id,m.name manager_name,cm.id co_manager_id,cm.name co_manager_name,
      a.history_cohort,a.sold_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
      FROM companies c LEFT JOIN revenue_accounts a ON a.company_id=c.id LEFT JOIN users s ON s.id=a.seller_id LEFT JOIN users m ON m.id=COALESCE(a.manager_id,c.owner_id) LEFT JOIN users cm ON cm.id=a.co_manager_id AND cm.id IS DISTINCT FROM m.id
      WHERE c.lifecycle IN ('active','paused','churned') OR a.company_id IS NOT NULL OR EXISTS(SELECT 1 FROM revenue_links WHERE company_id=c.id) ORDER BY c.name`),
      loadEntries(previousStart, end, connection),
      connection.query(
        `SELECT i.id,l.company_id,i.provider,i.total_cents,${invoiceBalanceSql} remaining_cents,i.status FROM revenue_invoices i LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id
      WHERE i.issued_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago' AND i.issued_at < (($2||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago'`,
        [start, end],
      ),
      connection.query(
        `SELECT count(*) FILTER (WHERE l.company_id IS NULL)::int unmapped,count(*) FILTER (WHERE i.classification='review')::int review FROM revenue_invoices i LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id WHERE i.status NOT IN ('draft','void')`,
      ),
      connection.query(
        "SELECT completed_at::text,status FROM revenue_sync_runs ORDER BY started_at DESC LIMIT 1",
      ),
      connection.query(
        `SELECT COALESCE(sum(c.amount_cents-COALESCE((SELECT sum(a.amount_cents) FROM revenue_check_allocations a WHERE a.check_id=c.id),0)),0)::int unallocated,COALESCE(sum(c.amount_cents) FILTER(WHERE c.cleared_on IS NULL),0)::int pending,(SELECT COALESCE(sum(amount_cents),0)::int FROM revenue_remittances WHERE check_id IS NULL) remittances FROM revenue_checks c WHERE c.returned_on IS NULL`,
      ),
      connection.query(
        "SELECT count(*)::int count,COALESCE(sum(unallocated_cents),0)::int amount FROM revenue_stripe_receipts WHERE unallocated_cents>0 AND classification='review'",
      ),
    ]);
  const selected = profiles.rows.filter(
    (a) =>
      (owners === null ||
        owners.some(
          (id) =>
            (relationship !== "managed" && a.seller_ids.includes(id)) ||
            (relationship !== "sold" &&
              (a.manager_id === id || a.co_manager_id === id)),
        )) &&
      (cohort !== "2026" ||
        a.history_cohort === "2026" ||
        a.sold_on?.startsWith("2026-")),
  );
  const ids = new Set<string>(selected.map((a) => a.company_id));
  const scoped = entries.filter((e) => e.company_id && ids.has(e.company_id));
  const current = scoped.filter((e) => {
    const m = reportingMonth(new Date(e.occurred_at));
    return m >= start && m <= end;
  });
  const prior = scoped.filter((e) => {
    const m = reportingMonth(new Date(e.occurred_at));
    return yearly ? m.startsWith(`${previousMonth}-`) : m === previousMonth;
  });
  const paymentRefs = (events: RevenueEntry[]) =>
    new Set(
      events
        .filter(
          (e) =>
            e.kind === "payment" &&
            e.status === "confirmed" &&
            e.amount_cents > 0,
        )
        .map((e) => `${e.provider}:${e.payment_reference}`),
    ).size;
  const monthEnd = new Date(
    Date.UTC(Number(end.slice(0, 4)), Number(end.slice(5, 7)), 0),
  )
    .toISOString()
    .slice(0, 10);
  const rows: RevenueRow[] = selected.map((a) => {
    const list = current.filter((e) => e.company_id === a.company_id),
      bills = invoices.rows.filter(
        (i) =>
          i.company_id === a.company_id &&
          !["draft", "void"].includes(i.status),
      );
    const collected = list
      .filter((e) => e.kind === "payment" && e.status === "confirmed")
      .reduce((s, e) => s + e.amount_cents, 0);
    const net = list.reduce((s, e) => s + signedCash(e), 0);
    return {
      companyId: a.company_id,
      name: a.name,
      sellerId: a.seller_id,
      sellerIds: a.seller_ids,
      sellerName: a.seller_name,
      managerId: a.manager_id,
      managerName: a.manager_name,
      coManagerId: a.co_manager_id,
      coManagerName: a.co_manager_name,
      soldOn: a.sold_on,
      lifecycle: a.lifecycle,
      currentMrrCents: a.current_mrr_cents,
      active: a.active_from
        ? a.active_from <= monthEnd &&
          (!a.active_until || a.active_until >= `${start}-01`)
        : a.lifecycle === "active",
      verified: a.verified,
      billed: bills.reduce((s, i) => s + i.total_cents, 0),
      credits: list
        .filter(
          (e) =>
            ["credit", "credit_reversal", "credit_adjustment"].includes(
              e.kind,
            ) && e.status === "confirmed",
        )
        .reduce(
          (s, e) =>
            s + (e.kind === "credit_reversal" ? -1 : 1) * e.amount_cents,
          0,
        ),
      collected,
      refunds: collected - net,
      net,
      recurring: list.reduce((s, e) => s + recurringCash(e), 0),
      unpaid: bills.reduce((s, i) => s + i.remaining_cents, 0),
      payments: paymentRefs(list),
      providers: [
        ...new Set([
          ...list.map((e) => e.provider),
          ...bills.map((i) => i.provider),
        ]),
      ],
    };
  });
  const total = (
    key:
      | "billed"
      | "credits"
      | "collected"
      | "refunds"
      | "net"
      | "recurring"
      | "unpaid",
  ) => rows.reduce((s, r) => s + r[key], 0);
  const currentRecurring = total("recurring"),
    previousRecurring = prior.reduce((s, e) => s + recurringCash(e), 0);
  const reconciliation = {
    unmappedInvoices: reconcile.rows[0].unmapped,
    reviewInvoices: reconcile.rows[0].review,
    unverifiedAccounts: rows.filter((r) => !r.verified).length,
    unallocatedChecks: checks.rows[0].unallocated,
    pendingChecks: checks.rows[0].pending + checks.rows[0].remittances,
    receiptReviewCount: receiptReview.rows[0].count,
    receiptReviewAmount: receiptReview.rows[0].amount,
    lastSync: sync.rows[0]?.completed_at || null,
    syncStatus: sync.rows[0]?.status || null,
    currentMonth: end >= currentMonth,
  };
  const trend = Array.from({ length: yearly ? 12 : 1 }, (_, index) => {
    const m = yearly ? `${month}-${String(index + 1).padStart(2, "0")}` : month;
    const events = scoped.filter(
      (e) => reportingMonth(new Date(e.occurred_at)) === m,
    );
    const before = scoped.filter(
      (e) => reportingMonth(new Date(e.occurred_at)) === priorMonth(m),
    );
    const recurring = events.reduce((s, e) => s + recurringCash(e), 0);
    return {
      month: m,
      recurring,
      net: events.reduce((s, e) => s + signedCash(e), 0),
      payments: paymentRefs(events),
      change: recurring - before.reduce((s, e) => s + recurringCash(e), 0),
      complete: m < currentMonth,
      future: m > currentMonth,
    };
  });
  return {
    month,
    period: yearly ? "year" : "month",
    trend,
    previousMonth,
    timezone: "America/Chicago",
    provisional:
      reconciliation.currentMonth ||
      !reconciliation.lastSync ||
      reconciliation.syncStatus !== "completed" ||
      Boolean(
        reconciliation.unmappedInvoices +
        reconciliation.reviewInvoices +
        reconciliation.unverifiedAccounts +
        reconciliation.unallocatedChecks +
        reconciliation.pendingChecks +
        reconciliation.receiptReviewCount,
      ),
    rows,
    entries: current,
    totals: {
      billed: total("billed"),
      credits: total("credits"),
      collected: total("collected"),
      refunds: total("refunds"),
      net: total("net"),
      recurring: currentRecurring,
      unpaid: total("unpaid"),
      payments: paymentRefs(current),
      payingAccounts: rows.filter((r) => r.collected > 0).length,
    },
    growth: {
      current: currentRecurring,
      previous: previousRecurring,
      change: currentRecurring - previousRecurring,
      percent:
        previousRecurring > 0
          ? ((currentRecurring - previousRecurring) / previousRecurring) * 100
          : null,
      lateCollections: current
        .filter((e) => e.service_start && e.service_start < `${start}-01`)
        .reduce((s, e) => s + recurringCash(e), 0),
      sources: ["stripe", "rjo"].map((provider) => ({
        provider,
        current: current
          .filter((e) => e.provider === provider)
          .reduce((s, e) => s + recurringCash(e), 0),
        previous: prior
          .filter((e) => e.provider === provider)
          .reduce((s, e) => s + recurringCash(e), 0),
      })),
    },
    reconciliation,
  };
}
