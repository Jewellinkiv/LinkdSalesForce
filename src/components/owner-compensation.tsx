"use client";
import { useEffect, useState } from "react";
import { priorMonth, reportingMonth } from "@/lib/revenue";
import { dollars, revenueApi } from "./revenue-client";

type Plan = {
  user_id: string;
  kind: string;
  effective_month: string;
  cohort_start: string;
  first_month_bps: number;
  residual_bps: number;
  bonus_cents: number | null;
};
type Preview = {
  month: string;
  userId: string;
  currentPlan: Plan | null;
  lines: {
    source: string;
    company: string;
    basis: number;
    rateBps: number;
    amount: number;
    kind: string;
  }[];
  total: number;
  warnings: string[];
  growth: { current: number; previous: number; change: number };
  changeSinceFinalized: number | null;
  statement: {
    id: string;
    total_cents: number;
    paid_cents: number;
    payouts: {
      id: string;
      amount: number;
      paidOn: string;
      reference: string;
    }[];
    created_at: string;
  } | null;
  sourceStatus: { syncStatus: string | null; lastSync: string | null };
};
type Config = {
  users: { id: string; name: string; email: string }[];
  plans: Plan[];
  defaults: { firstMonthBps: number; residualBps: number };
};
const value = (f: FormData, key: string) => String(f.get(key) || "");
export function OwnerCompensation() {
  const [config, setConfig] = useState<Config | null>(null),
    [userId, setUserId] = useState(""),
    [month, setMonth] = useState(priorMonth(reportingMonth())),
    [preview, setPreview] = useState<Preview | null>(null),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [revision, setRevision] = useState(0),
    [adjustmentId, setAdjustmentId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    let active = true;
    revenueApi("owner/plans")
      .then((data) => {
        if (active) {
          setConfig(data);
          setUserId((current) => current || data.users[0]?.id || "");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  useEffect(() => {
    if (!userId) return;
    let active = true;
    setPreview(null);
    revenueApi(`owner/compensation?${new URLSearchParams({ month, userId })}`)
      .then((data) => {
        if (active) setPreview(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [month, userId, revision]);
  async function save(path: string, input: unknown) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await revenueApi(path, input);
      setRevision((v) => v + 1);
      setMessage("Saved to your private records.");
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="owner-workspace revenue-view">
      <div className="row-between">
        <div>
          <h1>Owner workspace</h1>
          <p>Private compensation records</p>
        </div>
        <a className="button" href="/?view=performance">
          Back to team reports
        </a>
      </div>
      {error && (
        <p role="alert" className="revenue-error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <div className="revenue-toolbar">
        <label>
          Team member
          <select value={userId} onChange={(e) => setUserId(e.target.value)}>
            {config?.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name} · {u.email}
              </option>
            ))}
          </select>
        </label>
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
        <button className="button" onClick={() => setRevision((v) => v + 1)}>
          Refresh calculation
        </button>
      </div>
      {preview && (
        <>
          <div className="revenue-metrics">
            {[
              ["Calculated", dollars(preview.total)],
              [
                "Finalized",
                preview.statement
                  ? dollars(preview.statement.total_cents)
                  : "Not finalized",
              ],
              ["Recorded paid", dollars(preview.statement?.paid_cents || 0)],
            ].map(([label, v]) => (
              <div className="metric" key={label}>
                <span>{label}</span>
                <strong>{v}</strong>
              </div>
            ))}
          </div>
          {preview.warnings.map((w) => (
            <p key={w} className="revenue-error">
              {w}
            </p>
          ))}
          {preview.changeSinceFinalized !== null &&
            preview.changeSinceFinalized !== 0 && (
              <p role="status">
                Source records have changed by{" "}
                {dollars(preview.changeSinceFinalized)} since finalization. The
                saved statement is unchanged; record a correction in an open
                month.
              </p>
            )}
          <section className="panel">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Account / reason</th>
                    <th>Type</th>
                    <th>Eligible basis</th>
                    <th>Rate</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.lines.map((line) => (
                    <tr key={line.source}>
                      <td>{line.company}</td>
                      <td>{line.kind}</td>
                      <td>{dollars(line.basis)}</td>
                      <td>{line.rateBps ? `${line.rateBps / 100}%` : "—"}</td>
                      <td>{dollars(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!preview.lines.length && (
              <p className="report-note">
                No eligible payment allocations for this person and month.
              </p>
            )}
          </section>
          <details className="revenue-record-group">
            <summary>Reconciliation and monthly close</summary>
            <div className="revenue-detail">
              <p>
                Source sync:{" "}
                {preview.sourceStatus.syncStatus || "Not connected"} ·{" "}
                {preview.sourceStatus.lastSync || "No completed sync"}
              </p>
              <p>
                Company recurring growth: {dollars(preview.growth.current)}{" "}
                versus {dollars(preview.growth.previous)} (
                {dollars(preview.growth.change)} change).
              </p>
              <p>
                Cash receipts and reversals use their actual collection dates.
                Credits reduce collections; they are not subtracted again from
                cash. Annual receipts and uncertain service periods require
                review. Negative corrections remain visible.
              </p>
              {!preview.statement && (
                <form
                  className="revenue-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    save("owner/finalize", {
                      userId,
                      month,
                      note: value(new FormData(e.currentTarget), "note"),
                    });
                  }}
                >
                  <label>
                    Monthly reconciliation record
                    <textarea
                      name="note"
                      required
                      minLength={10}
                      placeholder="Record source coverage, RJO matching, credits and exceptions reviewed."
                    />
                  </label>
                  <button
                    className="button primary"
                    disabled={busy || preview.warnings.length > 0}
                  >
                    Finalize statement
                  </button>
                </form>
              )}
              {preview.statement && (
                <p>
                  Finalized{" "}
                  {new Date(preview.statement.created_at).toLocaleDateString()}.
                  Remaining:{" "}
                  {dollars(
                    preview.statement.total_cents -
                      preview.statement.paid_cents,
                  )}
                  .
                </p>
              )}
            </div>
          </details>
          {preview.statement && (
            <details className="revenue-record-group">
              <summary>Payments recorded and payment entry</summary>
              {preview.statement.payouts.length > 0 && (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Paid on</th>
                        <th>Reference</th>
                        <th>Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.statement.payouts.map((payment) => (
                        <tr key={payment.id}>
                          <td>{payment.paidOn}</td>
                          <td>{payment.reference}</td>
                          <td>{dollars(payment.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <form
                className="revenue-form revenue-detail"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  save("owner/payout", {
                    statementId: preview.statement!.id,
                    amountCents: Math.round(Number(f.get("amount")) * 100),
                    paidOn: value(f, "date"),
                    reference: value(f, "reference"),
                  });
                }}
              >
                <label>
                  Amount ($)
                  <input
                    name="amount"
                    type="number"
                    min="0.01"
                    step="0.01"
                    required
                  />
                </label>
                <label>
                  Paid on
                  <input name="date" type="date" required />
                </label>
                <label>
                  Payroll / payment reference
                  <input name="reference" required minLength={3} />
                </label>
                <button className="button primary" disabled={busy}>
                  Record payment
                </button>
              </form>
            </details>
          )}
          <details className="revenue-record-group">
            <summary>Adjustment or prior-month correction</summary>
            <form
              className="revenue-form revenue-detail"
              onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const saved = await save("owner/adjustment", {
                  requestId: adjustmentId,
                  userId,
                  month: value(f, "month"),
                  amountCents: Math.round(Number(f.get("amount")) * 100),
                  reason: value(f, "reason"),
                  sourceStatementId: preview.statement?.id || null,
                });
                if (saved) setAdjustmentId(crypto.randomUUID());
              }}
            >
              <label>
                Open month
                <input
                  name="month"
                  type="month"
                  required
                  defaultValue={reportingMonth()}
                />
              </label>
              <label>
                Adjustment ($, negative to reduce)
                <input name="amount" type="number" step="0.01" required />
              </label>
              <label>
                Reason
                <textarea name="reason" required minLength={10} />
              </label>
              <button className="button primary" disabled={busy}>
                Record adjustment
              </button>
            </form>
          </details>
        </>
      )}
      {config && (
        <details className="revenue-record-group">
          <summary>Private plan settings</summary>
          <form
            key={`${userId}:${preview?.currentPlan?.effective_month || ""}`}
            className="revenue-form revenue-detail"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              save("owner/plan", {
                userId,
                kind: value(f, "kind"),
                effectiveMonth: value(f, "effective"),
                cohortStart: value(f, "cohort"),
                firstMonthBps: Math.round(Number(f.get("first")) * 100),
                residualBps: Math.round(Number(f.get("residual")) * 100),
                bonusCents:
                  value(f, "bonus") === ""
                    ? null
                    : Math.round(Number(f.get("bonus")) * 100),
              });
            }}
          >
            <label>
              Plan
              <select
                name="kind"
                defaultValue={preview?.currentPlan?.kind || "sales"}
              >
                <option value="sales">Sales</option>
                <option value="operations">Operations growth</option>
              </select>
            </label>
            <label>
              Effective month
              <input
                name="effective"
                type="month"
                required
                defaultValue={
                  preview?.currentPlan?.effective_month || "2026-01"
                }
              />
            </label>
            <label>
              Eligible sales from
              <input
                name="cohort"
                type="date"
                required
                defaultValue={
                  preview?.currentPlan?.cohort_start || "2026-01-01"
                }
              />
            </label>
            <label>
              First service month (%)
              <input
                name="first"
                type="number"
                step="0.01"
                min="0"
                max="100"
                required
                defaultValue={
                  (preview?.currentPlan?.first_month_bps ??
                    config.defaults.firstMonthBps) / 100
                }
              />
            </label>
            <label>
              Residual from second service month (%)
              <input
                name="residual"
                type="number"
                step="0.01"
                min="0"
                max="100"
                required
                defaultValue={
                  (preview?.currentPlan?.residual_bps ??
                    config.defaults.residualBps) / 100
                }
              />
            </label>
            <label>
              Fixed growth bonus ($)
              <input
                name="bonus"
                type="number"
                step="0.01"
                min="0"
                defaultValue={
                  preview?.currentPlan?.bonus_cents == null
                    ? ""
                    : preview.currentPlan.bonus_cents / 100
                }
              />
            </label>
            <button className="button primary" disabled={busy || !userId}>
              Save private plan
            </button>
          </form>
        </details>
      )}
    </main>
  );
}
