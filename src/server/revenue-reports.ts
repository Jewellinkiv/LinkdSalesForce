import { db, type Connection } from "./db";
import { HttpError } from "./auth";
import { monthInput } from "./revenue-ledger";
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
    a.seller_id,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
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
    a.seller_id,a.sold_on::text,a.first_service_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
    FROM revenue_customer_credits b LEFT JOIN revenue_links l ON l.provider='stripe' AND l.external_id=b.customer_id LEFT JOIN companies c ON c.id=l.company_id LEFT JOIN revenue_accounts a ON a.company_id=l.company_id
    WHERE b.occurred_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago' AND b.occurred_at < (($2||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago'`,
      [from, through],
    )
  ).rows;
  return [...regular, ...credits];
}
export async function revenueReport(
  month: string,
  user: User,
  owner = "all",
  relationship = "either",
  cohort = "all",
  connection: Connection = db,
): Promise<RevenueReport> {
  monthInput.parse(month);
  if (
    !["either", "sold", "managed"].includes(relationship) ||
    !["all", "2026"].includes(cohort)
  )
    throw new HttpError(400, "Invalid report filter.");
  if (user.role === "sales") {
    if (owner !== "all" && owner !== user.id)
      throw new HttpError(403, "Use your own account report.");
    owner = user.id;
  }
  const previousMonth = priorMonth(month);
  const [profiles, entries, invoices, reconcile, sync, checks] =
    await Promise.all([
      connection.query(`SELECT c.id company_id,c.name,c.owner_id,c.lifecycle,a.seller_id,s.name seller_name,COALESCE(a.manager_id,c.owner_id) manager_id,m.name manager_name,
      a.sold_on::text,a.active_from::text,a.active_until::text,COALESCE(a.verified,false) verified
      FROM companies c LEFT JOIN revenue_accounts a ON a.company_id=c.id LEFT JOIN users s ON s.id=a.seller_id LEFT JOIN users m ON m.id=COALESCE(a.manager_id,c.owner_id)
      WHERE c.lifecycle IN ('active','paused','churned') OR a.company_id IS NOT NULL OR EXISTS(SELECT 1 FROM revenue_links WHERE company_id=c.id) ORDER BY c.name`),
      loadEntries(previousMonth, month, connection),
      connection.query(
        `SELECT i.id,l.company_id,i.provider,i.total_cents,i.remaining_cents,i.status FROM revenue_invoices i LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id
      WHERE i.issued_at >= ($1||'-01')::timestamp AT TIME ZONE 'America/Chicago' AND i.issued_at < (($1||'-01')::date+interval '1 month')::timestamp AT TIME ZONE 'America/Chicago'`,
        [month],
      ),
      connection.query(
        `SELECT count(*) FILTER (WHERE l.company_id IS NULL)::int unmapped,count(*) FILTER (WHERE i.classification='review')::int review FROM revenue_invoices i LEFT JOIN revenue_links l ON l.provider=i.provider AND l.external_id=i.customer_id WHERE i.status NOT IN ('draft','void')`,
      ),
      connection.query(
        "SELECT completed_at::text,status FROM revenue_sync_runs ORDER BY started_at DESC LIMIT 1",
      ),
      connection.query(
        `SELECT COALESCE(sum(c.amount_cents-COALESCE((SELECT sum(a.amount_cents) FROM revenue_check_allocations a WHERE a.check_id=c.id),0)),0)::int unallocated FROM revenue_checks c WHERE c.returned_on IS NULL`,
      ),
    ]);
  const selected = profiles.rows.filter(
    (a) =>
      (owner === "all" ||
        (relationship !== "managed" && a.seller_id === owner) ||
        (relationship !== "sold" && a.manager_id === owner)) &&
      (cohort !== "2026" || a.sold_on?.startsWith("2026-")),
  );
  const ids = new Set<string>(selected.map((a) => a.company_id));
  const scoped = entries.filter((e) => e.company_id && ids.has(e.company_id));
  const current = scoped.filter(
    (e) => reportingMonth(new Date(e.occurred_at)) === month,
  );
  const prior = scoped.filter(
    (e) => reportingMonth(new Date(e.occurred_at)) === previousMonth,
  );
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
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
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
      sellerName: a.seller_name,
      managerId: a.manager_id,
      managerName: a.manager_name,
      soldOn: a.sold_on,
      active: a.active_from
        ? a.active_from <= monthEnd &&
          (!a.active_until || a.active_until >= `${month}-01`)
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
    lastSync: sync.rows[0]?.completed_at || null,
    syncStatus: sync.rows[0]?.status || null,
    currentMonth: month >= reportingMonth(),
  };
  return {
    month,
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
        reconciliation.unallocatedChecks,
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
        .filter((e) => e.service_start && e.service_start < `${month}-01`)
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
