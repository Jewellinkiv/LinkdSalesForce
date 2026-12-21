// Shared report types deliberately contain no compensation fields.
export type RevenueRow = {
  companyId: string;
  name: string;
  sellerId: string | null;
  sellerIds: string[];
  sellerName: string | null;
  managerId: string | null;
  managerName: string | null;
  coManagerId?: string | null;
  coManagerName?: string | null;
  soldOn: string | null;
  active: boolean;
  // Present-day contract fields, independent of the payment reporting period.
  lifecycle?: "prospect" | "onboarding" | "active" | "paused" | "churned";
  currentMrrCents?: number | null;
  verified: boolean;
  billed: number;
  credits: number;
  collected: number;
  refunds: number;
  net: number;
  recurring: number;
  unpaid: number;
  payments: number;
  providers: string[];
};
export type RevenueEntry = {
  id: string;
  company_id: string | null;
  company_name: string | null;
  provider: string;
  external_id: string;
  kind: string;
  amount_cents: number;
  occurred_at: string;
  status: string;
  payment_reference: string;
  source_reference: string;
  invoice_reference: string;
  service_start: string | null;
  service_end: string | null;
  classification: string;
  recurring_cents: number;
  total_cents: number;
  seller_id: string | null;
  seller_ids?: string[];
  sold_on: string | null;
  first_service_on: string | null;
  active_from: string | null;
  active_until: string | null;
  verified: boolean;
};
export type RevenueReport = {
  month: string;
  period: "month" | "year";
  trend: {
    month: string;
    recurring: number;
    net: number;
    payments: number;
    change: number;
    complete: boolean;
    future: boolean;
  }[];
  previousMonth: string;
  timezone: string;
  provisional: boolean;
  rows: RevenueRow[];
  entries: RevenueEntry[];
  totals: {
    billed: number;
    credits: number;
    collected: number;
    refunds: number;
    net: number;
    recurring: number;
    unpaid: number;
    payments: number;
    payingAccounts: number;
  };
  growth: {
    current: number;
    previous: number;
    change: number;
    percent: number | null;
    lateCollections: number;
    sources: { provider: string; current: number; previous: number }[];
  };
  reconciliation: {
    unmappedInvoices: number;
    reviewInvoices: number;
    unverifiedAccounts: number;
    unallocatedChecks: number;
    pendingChecks: number;
    receiptReviewCount: number;
    receiptReviewAmount: number;
    lastSync: string | null;
    syncStatus: string | null;
    currentMonth: boolean;
  };
};
export function reportingMonth(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  return `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
}
export function priorMonth(month: string) {
  const [year, m] = month.split("-").map(Number);
  return `${m === 1 ? year - 1 : year}-${String(m === 1 ? 12 : m - 1).padStart(2, "0")}`;
}
export function signedCash(
  entry: Pick<RevenueEntry, "kind" | "status" | "amount_cents">,
) {
  if (
    entry.status !== "confirmed" ||
    !["payment", "refund", "dispute", "recovery"].includes(entry.kind)
  )
    return 0;
  return (
    (entry.kind === "refund" || entry.kind === "dispute" ? -1 : 1) *
    entry.amount_cents
  );
}
export function recurringCash(
  entry: Pick<
    RevenueEntry,
    | "kind"
    | "status"
    | "amount_cents"
    | "classification"
    | "total_cents"
    | "recurring_cents"
  >,
) {
  if (entry.classification !== "recurring" || !entry.total_cents) return 0;
  return Math.round(
    (signedCash(entry) * entry.recurring_cents) / entry.total_cents,
  );
}
