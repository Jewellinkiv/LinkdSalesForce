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
    [period, setPeriod] = useState<"month" | "year">("month"),
    [owners, setOwners] = useState<string[]>(
      workspace.user.role === "sales" ? [workspace.user.id] : [],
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
    const params = new URLSearchParams({
      month: period === "year" ? month.slice(0, 4) : month,
      relationship,
      cohort,
    });
    for (const id of owners) params.append("owners", id);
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
  }, [month, period, owners, relationship, cohort, revision]);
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
              Period
              <select
                value={period}
                onChange={(e) => setPeriod(e.target.value as "month" | "year")}
              >
                <option value="month">Month</option>
                <option value="year">Full year</option>
              </select>
            </label>
            <label>
              {period === "year" ? "Year" : "Month"}
              {period === "year" ? (
                <select
                  value={month.slice(0, 4)}
                  onChange={(e) =>
                    setMonth(`${e.target.value}-${month.slice(5)}`)
                  }
                >
                  {Array.from(
                    {
                      length: Math.max(
                        1,
                        Number(reportingMonth().slice(0, 4)) - 2026 + 1,
                      ),
                    },
                    (_, i) => String(2026 + i),
                  ).map((year) => (
                    <option value={year} key={year}>
                      {year}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="month"
                  min="2026-01"
                  value={month}
                  onChange={(e) => {
                    if (e.target.value) setMonth(e.target.value);
                  }}
                />
              )}
            </label>
            <details className="revenue-team-picker">
              <summary>
                {owners.length === 0
                  ? "All team members"
                  : owners.length === 1
                    ? workspace.users.find((u) => u.id === owners[0])?.name ||
                      "Team member"
                    : `${owners.length} team members`}
              </summary>
              <div className="revenue-team-options">
                {access.global && (
                  <label>
                    <input
                      type="checkbox"
                      checked={owners.length === 0}
                      onChange={() => setOwners([])}
                    />
                    All team members
                  </label>
                )}
                {workspace.users
                  .filter((u) => access.global || u.id === workspace.user.id)
                  .map((u) => (
                    <label key={u.id}>
                      <input
                        type="checkbox"
                        checked={owners.includes(u.id)}
                        disabled={!access.global}
                        onChange={(e) =>
                          setOwners((current) =>
                            e.target.checked
                              ? [...current, u.id]
                              : current.filter((id) => id !== u.id),
                          )
                        }
                      />
                      {u.name}
                    </label>
                  ))}
              </div>
            </details>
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
              Account history
              <select
                value={cohort}
                onChange={(e) => setCohort(e.target.value)}
              >
                <option value="all">All history</option>
                <option value="2026">2026 account history</option>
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
                  · {report.month}
                </h2>
                {report.provisional && (
                  <span className="badge amber">Provisional</span>
                )}
              </div>
              <div className="revenue-metrics">
                {(tab === "accounts"
                  ? [
                      [
                        report.period === "year"
                          ? "Active during year"
                          : "Active accounts",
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
                        `Remaining on invoices issued in the selected ${report.period}`,
                      ],
                    ]
                  : report.period === "year"
                    ? [
                        [
                          "Recurring received",
                          dollars(report.totals.recurring),
                          `${report.month} · net recurring payments`,
                        ],
                        [
                          "Months with growth",
                          String(
                            report.trend.filter(
                              (m) => m.complete && m.change > 0,
                            ).length,
                          ),
                          "Completed months compared with their prior month",
                        ],
                        [
                          "Payments received",
                          dollars(report.totals.collected),
                          `${report.totals.payments} payments · ${report.totals.payingAccounts} paying accounts`,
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
                          <th>{report.month}</th>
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
              {report.period === "year" && (
                <section className="panel">
                  <div className="panel-head">
                    <h2>Monthly payment history · {report.month}</h2>
                  </div>
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Month</th>
                          <th>Payments</th>
                          <th>Net received</th>
                          <th>Recurring received</th>
                          <th>Change from prior month</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.trend.map((m) => (
                          <tr key={m.month}>
                            <td>
                              {m.month}
                              {!m.complete && !m.future && (
                                <span className="badge amber">In progress</span>
                              )}
                            </td>
                            <td>{m.future ? "—" : m.payments}</td>
                            <td>{m.future ? "—" : dollars(m.net)}</td>
                            <td>{m.future ? "—" : dollars(m.recurring)}</td>
                            <td>{m.future ? "—" : dollars(m.change)}</td>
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
                    <dt>RJO remittances / checks awaiting confirmation</dt>
                    <dd>{dollars(report.reconciliation.pendingChecks)}</dd>
                    <dt>Standalone receipts needing classification</dt>
                    <dd>
                      {report.reconciliation.receiptReviewCount} ·{" "}
                      {dollars(report.reconciliation.receiptReviewAmount)}
                    </dd>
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
