"use client";
import { useEffect, useState } from "react";
import type { Workspace } from "@/lib/types";
import { reportingMonth, type RevenueReport } from "@/lib/revenue";
import { BillingRecords } from "./revenue-records";

import { dollars, revenueApi } from "./revenue-client";
function exportRows(report: RevenueReport) {
  const rows = [
    [
      "Account",
      "Sold by",
      "Managed by",
      "Sale date",
      "Billed",
      "Stripe credits",
      "Payments received",
      "Refunds / returns",
      "Net received",
      "Currently unpaid",
      "Payment count",
    ],
    ...report.rows.map((r) => [
      r.name,
      r.sellerName || "",
      r.managerName || "",
      r.soldOn || "",
      ...["billed", "credits", "collected", "refunds", "net", "unpaid"].map(
        (k) => ((r[k as keyof typeof r] as number) / 100).toFixed(2),
      ),
      String(r.payments),
    ]),
  ];
  const csv = rows
    .map((row) =>
      row
        .map(
          (v) =>
            '"' +
            (/^[=+@\-\t\r]/.test(String(v)) ? "'" : "") +
            String(v).replaceAll('"', '""') +
            '"',
        )
        .join(","),
    )
    .join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `account-performance-${report.month}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}
export function RevenueReports({ workspace }: { workspace: Workspace }) {
  const [tab, setTab] = useState("accounts"),
    [month, setMonth] = useState(reportingMonth()),
    [owner, setOwner] = useState(
      workspace.user.role === "sales" ? workspace.user.id : "all",
    ),
    [relationship, setRelationship] = useState("either"),
    [cohort, setCohort] = useState("all");
  const [report, setReport] = useState<RevenueReport | null>(null),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0),
    [selected, setSelected] = useState("");
  const [access, setAccess] = useState({
    manage: false,
    global: false,
    owner: false,
  });
  useEffect(() => {
    revenueApi("revenue/access")
      .then(setAccess)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError("");
    const params = new URLSearchParams({ month, owner, relationship, cohort });
    revenueApi(`revenue/report?${params}`)
      .then((value) => {
        if (!cancelled) setReport(value);
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [month, owner, relationship, cohort, revision]);
  return (
    <div className="revenue-view">
      <div className="revenue-tabs" role="tablist" aria-label="Payment reports">
        {[
          ["accounts", "Account performance"],
          ["growth", "Revenue growth"],
          ...(access.manage ? [["records", "Billing records"]] : []),
        ].map(([id, label]) => (
          <button
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`button ${tab === id ? "primary" : ""}`}
            key={id}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
        {access.owner && (
          <a className="button" href="/owner/compensation">
            Owner workspace
          </a>
        )}
      </div>
      {tab === "records" ? (
        <BillingRecords
          workspace={workspace}
          changed={() => setRevision((v) => v + 1)}
        />
      ) : (
        <>
          <div className="revenue-toolbar">
            <label>
              Month
              <input
                type="month"
                min="2026-01"
                value={month}
                onChange={(e) => {
                  if (e.target.value) setMonth(e.target.value);
                }}
              />
            </label>
            <label>
              Team member
              <select value={owner} onChange={(e) => setOwner(e.target.value)}>
                {access.global && <option value="all">All team members</option>}
                {workspace.users
                  .filter((u) => access.global || u.id === workspace.user.id)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Relationship
              <select
                value={relationship}
                onChange={(e) => setRelationship(e.target.value)}
              >
                <option value="either">Sold or managed</option>
                <option value="sold">Sold by</option>
                <option value="managed">Managed by</option>
              </select>
            </label>
            <label>
              Sales cohort
              <select
                value={cohort}
                onChange={(e) => setCohort(e.target.value)}
              >
                <option value="all">All sale dates</option>
                <option value="2026">Sold in 2026</option>
              </select>
            </label>
            <button
              className="button"
              onClick={() => setRevision((v) => v + 1)}
            >
              Refresh
            </button>
            <button
              className="button"
              disabled={!report}
              onClick={() => report && exportRows(report)}
            >
              Export accounts
            </button>
          </div>
          {error && (
            <p role="alert" className="revenue-error">
              {error}
            </p>
          )}
          {!report && !error && <p role="status">Loading payment history…</p>}
          {report && (
            <>
              <div className="row-between">
                <h2>
                  {tab === "growth"
                    ? "Recurring payments received"
                    : "Account payments"}{" "}
                  · {month}
                </h2>
                {report.provisional && (
                  <span className="badge amber">Provisional</span>
                )}
              </div>
              <div className="revenue-metrics">
                {(tab === "accounts"
                  ? [
                      [
                        "Active accounts",
                        String(report.rows.filter((r) => r.active).length),
                        `${report.rows.length} accounts in this report`,
                      ],
                      [
                        "Payments received",
                        dollars(report.totals.collected),
                        `${report.totals.payments} payments · ${report.totals.payingAccounts} paying accounts`,
                      ],
                      [
                        "Currently unpaid",
                        dollars(report.totals.unpaid),
                        "Remaining on invoices issued in the selected month",
                      ],
                    ]
                  : [
                      [
                        "Previous month",
                        dollars(report.growth.previous),
                        `${report.previousMonth} · net recurring payments`,
                      ],
                      [
                        "Selected month",
                        dollars(report.growth.current),
                        `${month} · net recurring payments`,
                      ],
                      [
                        "Monthly change",
                        dollars(report.growth.change),
                        report.growth.percent === null
                          ? "No positive comparison baseline"
                          : `${report.growth.percent.toFixed(1)}%`,
                      ],
                    ]
                ).map(([label, value, detail]) => (
                  <div className="metric" key={label}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                    <small>{detail}</small>
                  </div>
                ))}
              </div>
              {tab === "accounts" ? (
                <section className="panel">
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Account</th>
                          <th>Relationship</th>
                          <th>Billed</th>
                          <th>Stripe credits</th>
                          <th>Received</th>
                          <th>Net received</th>
                          <th>Currently unpaid</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.rows.map((r) => (
                          <tr key={r.companyId}>
                            <td>
                              <button
                                className="heading-button"
                                onClick={() =>
                                  setSelected(
                                    selected === r.companyId ? "" : r.companyId,
                                  )
                                }
                              >
                                {r.name}
                              </button>
                              <div className="revenue-muted">
                                {r.providers.join(" / ") ||
                                  "No billing records"}{" "}
                                · {r.active ? "Active" : "Inactive"}
                              </div>
                            </td>
                            <td>
                              <div>Sold: {r.sellerName || "Unverified"}</div>
                              <div className="revenue-muted">
                                Managed: {r.managerName || "Unassigned"}
                              </div>
                            </td>
                            <td className="numeric">{dollars(r.billed)}</td>
                            <td className="numeric">{dollars(r.credits)}</td>
                            <td className="numeric">
                              {dollars(r.collected)}
                              <div className="revenue-muted">
                                {r.payments} payments
                              </div>
                            </td>
                            <td className="numeric">{dollars(r.net)}</td>
                            <td className="numeric">{dollars(r.unpaid)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {report.rows.length === 0 && (
                    <p className="report-note">
                      No accounts match these filters. Billing records and
                      verified sales history will appear here once connected.
                    </p>
                  )}
                </section>
              ) : (
                <section className="panel">
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Source</th>
                          <th>{report.previousMonth}</th>
                          <th>{month}</th>
                          <th>Change</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.growth.sources.map((s) => (
                          <tr key={s.provider}>
                            <td>
                              {s.provider === "rjo"
                                ? "RJO cleared checks"
                                : "Stripe"}
                            </td>
                            <td>{dollars(s.previous)}</td>
                            <td>{dollars(s.current)}</td>
                            <td>{dollars(s.current - s.previous)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
              {selected && tab === "accounts" && (
                <section className="panel">
                  <div className="panel-head">
                    <h2>
                      {report.rows.find((r) => r.companyId === selected)?.name}{" "}
                      · payment history
                    </h2>
                    <button
                      className="text-button"
                      onClick={() => setSelected("")}
                    >
                      Close
                    </button>
                  </div>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Source / reference</th>
                          <th>Type</th>
                          <th>Service period</th>
                          <th>Status</th>
                          <th>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.entries
                          .filter((e) => e.company_id === selected)
                          .map((e) => (
                            <tr key={e.id}>
                              <td>
                                {new Date(e.occurred_at).toLocaleDateString(
                                  "en-US",
                                  { timeZone: report.timezone },
                                )}
                              </td>
                              <td>
                                {e.provider} · {e.source_reference}
                                <div className="revenue-muted">
                                  {e.invoice_reference}
                                </div>
                              </td>
                              <td>{e.kind.replaceAll("_", " ")}</td>
                              <td>
                                {e.service_start || "—"}
                                {e.service_end ? ` – ${e.service_end}` : ""}
                              </td>
                              <td>{e.status}</td>
                              <td>{dollars(e.amount_cents)}</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}
              <details className="revenue-reconciliation">
                <summary>Reconciliation details</summary>
                <div className="panel revenue-detail">
                  <dl>
                    <dt>Reporting time zone</dt>
                    <dd>{report.timezone}</dd>
                    <dt>Stripe credits issued</dt>
                    <dd>
                      {dollars(report.totals.credits)} · reductions to billing,
                      not additional cash deductions
                    </dd>
                    <dt>Refunds, returns and disputes, less recoveries</dt>
                    <dd>{dollars(report.totals.refunds)}</dd>
                    <dt>Earlier service periods collected this month</dt>
                    <dd>{dollars(report.growth.lateCollections)}</dd>
                    <dt>Unmatched invoices</dt>
                    <dd>{report.reconciliation.unmappedInvoices}</dd>
                    <dt>Invoices needing classification</dt>
                    <dd>{report.reconciliation.reviewInvoices}</dd>
                    <dt>Accounts needing history verification</dt>
                    <dd>{report.reconciliation.unverifiedAccounts}</dd>
                    <dt>Unallocated RJO checks</dt>
                    <dd>{dollars(report.reconciliation.unallocatedChecks)}</dd>
                    <dt>Last Stripe sync</dt>
                    <dd>
                      {report.reconciliation.lastSync
                        ? new Date(
                            report.reconciliation.lastSync,
                          ).toLocaleString()
                        : "Not connected"}{" "}
                      · {report.reconciliation.syncStatus || "Pending"}
                    </dd>
                  </dl>
                  <p className="report-note">
                    Payments use collection dates. Credits and refunds retain
                    their own dates. RJO checks count after clearing and
                    allocation. Recurring amounts exclude tax and unclassified
                    items; annual receipts can affect cash growth. Contract MRR
                    remains in Reports. Current-month comparisons are
                    incomplete. Unpaid balances reflect current invoice status.
                  </p>
                </div>
              </details>
            </>
          )}
        </>
      )}
    </div>
  );
}
