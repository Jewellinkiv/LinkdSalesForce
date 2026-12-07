"use client";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Workspace } from "@/lib/types";
import { revenueApi, dollars } from "./revenue-client";

type Account = {
  id: string;
  name: string;
  owner_id: string;
  seller_id: string | null;
  shared_seller_ids: string[] | null;
  manager_id: string | null;
  sold_on: string | null;
  first_service_on: string | null;
  active_from: string | null;
  active_until: string | null;
  verified: boolean;
  evidence: string;
};
type Invoice = {
  id: string;
  provider: string;
  external_id: string;
  customer_id: string;
  company_name: string | null;
  total_cents: number;
  remaining_cents: number;
  recurring_cents: number;
  classification: string;
  service_start: string | null;
  service_end: string | null;
  review_reason: string;
  rjo_customer: boolean;
};
type Check = {
  id: string;
  check_number: string;
  amount_cents: number;
  allocated_cents: number;
  received_on: string;
  deposited_on: string | null;
  cleared_on: string | null;
  returned_on: string | null;
  reference: string;
};
type Management = {
  accounts: Account[];
  links: { provider: string; external_id: string; company_id: string }[];
  invoices: Invoice[];
  checks: Check[];
  remittances: {
    external_id: string;
    month: string;
    received_on: string;
    amount_cents: number;
    reference: string;
    check_id: string | null;
    lines: { invoice: string; companyName: string; cents: number }[];
  }[];
  runs: {
    id: string;
    status: string;
    started_at: string;
    invoices: number;
    error: string | null;
  }[];
  receipts: {
    charge_id: string;
    company_name: string;
    unallocated_cents: number;
    reference: string;
    classification: string;
  }[];
  stripeConfigured: boolean;
};
const text = (f: FormData, key: string) => String(f.get(key) || "").trim();
const nullable = (f: FormData, key: string) => text(f, key) || null;
const amount = (f: FormData, key: string) =>
  Math.round(Number(f.get(key)) * 100);
function Field({
  label,
  name,
  type = "text",
  value = "",
  required = true,
}: {
  label: string;
  name: string;
  type?: string;
  value?: string | number;
  required?: boolean;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        type={type}
        defaultValue={value}
        required={required}
        step={type === "number" ? "0.01" : undefined}
        min={type === "number" ? 0 : undefined}
      />
    </label>
  );
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="revenue-record-group">
      <summary>{title}</summary>
      <div className="revenue-detail">{children}</div>
    </details>
  );
}

export function BillingRecords({
  workspace,
  changed,
}: {
  workspace: Workspace;
  changed: () => void;
}) {
  const [search, setSearch] = useState("");
  const [data, setData] = useState<Management | null>(null),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [company, setCompany] = useState(""),
    [checkId, setCheckId] = useState(""),
    [reviewId, setReviewId] = useState("");
  const [history, setHistory] = useState<unknown>(null),
    [preview, setPreview] = useState<{
      fingerprint: string;
      counts: Record<string, number>;
      alreadyImported: boolean;
    } | null>(null);
  const refresh = async () =>
    setData(
      await revenueApi(`revenue/manage?${new URLSearchParams({ search })}`),
    );
  useEffect(() => {
    refresh().catch((e) => setError(e.message));
  }, []);
  async function save(path: string, body: unknown, success = "Saved.") {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await revenueApi(path, body);
      await refresh();
      changed();
      setMessage(success);
      return result;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setBusy(false);
    }
  }
  function submit(path: string, convert: (f: FormData) => unknown) {
    return async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      await save(path, convert(new FormData(e.currentTarget)));
    };
  }
  if (!data) return <p role="status">{error || "Loading billing records…"}</p>;
  const account = data.accounts.find((a) => a.id === company),
    check = data.checks.find((c) => c.id === checkId),
    invoice = data.invoices.find((i) => i.id === reviewId);
  const users = (name: string, value?: string | null) => (
    <label>
      {name === "sellerId" ? "Original salesperson" : "Account manager"}
      <select name={name} defaultValue={value || ""}>
        <option value="">Unverified / unassigned</option>
        {workspace.users.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="revenue-records">
      {error && (
        <p role="alert" className="revenue-error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <section className="panel revenue-detail">
        <div className="row-between">
          <div>
            <h2>Stripe connection</h2>
            <p>
              {data.stripeConfigured
                ? "Payment and credit sync configured"
                : "Connection needs the server-side Stripe account and read access"}
            </p>
          </div>
          <button
            className="button primary"
            disabled={busy || !data.stripeConfigured}
            onClick={() =>
              save(
                "revenue/stripe-sync",
                {},
                "Sync queued. Refresh to see progress.",
              )
            }
          >
            Sync payment history
          </button>
        </div>
        <button
          className="text-button"
          onClick={() => refresh().catch((e) => setError(e.message))}
        >
          Refresh sync status
        </button>
        {data.runs.slice(0, 3).map((r) => (
          <p className="revenue-muted" key={r.id}>
            {new Date(r.started_at).toLocaleString()} · {r.status} ·{" "}
            {r.invoices} invoices {r.error && `· ${r.error}`}
          </p>
        ))}
      </section>
      <Group title="Account ownership and 2026 history">
        <label>
          Account
          <select value={company} onChange={(e) => setCompany(e.target.value)}>
            <option value="">Choose an account</option>
            {data.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        {account && (
          <form
            key={account.id}
            className="revenue-form"
            onSubmit={submit("revenue/account", (f) => ({
              companyId: account.id,
              sellerId: nullable(f, "sellerId"),
              sharedSellerIds: account.shared_seller_ids || [],
              managerId: nullable(f, "managerId"),
              soldOn: nullable(f, "soldOn"),
              firstServiceOn: nullable(f, "firstServiceOn"),
              activeFrom: nullable(f, "activeFrom"),
              activeUntil: nullable(f, "activeUntil"),
              verified: f.get("verified") === "on",
              evidence: text(f, "evidence"),
            }))}
          >
            {account.shared_seller_ids?.length ? (
              <p>
                Historical shared sales:{" "}
                {workspace.users
                  .filter((u) => account.shared_seller_ids?.includes(u.id))
                  .map((u) => u.name)
                  .join(", ")}
              </p>
            ) : null}
            {users("sellerId", account.seller_id)}
            {users("managerId", account.manager_id || account.owner_id)}
            <Field
              label="Original sale date"
              name="soldOn"
              type="date"
              value={account.sold_on || ""}
              required={false}
            />
            <Field
              label="First service period starts"
              name="firstServiceOn"
              type="date"
              value={account.first_service_on || ""}
              required={false}
            />
            <Field
              label="Active from"
              name="activeFrom"
              type="date"
              value={account.active_from || ""}
              required={false}
            />
            <Field
              label="Active through (optional)"
              name="activeUntil"
              type="date"
              value={account.active_until || ""}
              required={false}
            />
            <Field
              label="Source / evidence"
              name="evidence"
              value={account.evidence}
            />
            <label className="revenue-checkbox">
              <input
                name="verified"
                type="checkbox"
                defaultChecked={account.verified}
              />
              History verified against source records
            </label>
            <button disabled={busy} className="button primary">
              Save account history
            </button>
          </form>
        )}
      </Group>
      <Group title="Match billing customers to accounts">
        <form
          className="revenue-form"
          onSubmit={submit("revenue/link", (f) => ({
            provider: text(f, "provider"),
            externalId: text(f, "externalId"),
            companyId: text(f, "companyId"),
          }))}
        >
          <label>
            Source
            <select name="provider">
              <option value="stripe">Stripe</option>
              <option value="rjo">RJO</option>
            </select>
          </label>
          <Field label="Customer ID from source" name="externalId" />
          <label>
            Sales Force account
            <select name="companyId" required>
              <option value="">Choose account</option>
              {data.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <button className="button primary" disabled={busy}>
            Link customer
          </button>
        </form>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Source</th>
                <th>Customer ID</th>
                <th>Account</th>
              </tr>
            </thead>
            <tbody>
              {data.links.map((l) => (
                <tr key={`${l.provider}:${l.external_id}`}>
                  <td>{l.provider}</td>
                  <td>{l.external_id}</td>
                  <td>
                    {data.accounts.find((a) => a.id === l.company_id)?.name}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Group>
      <Group title="Record RJO billing">
        <form
          className="revenue-form"
          onSubmit={submit("revenue/rjo-invoice", (f) => ({
            externalId: text(f, "externalId"),
            customerId: text(f, "customerId"),
            issuedOn: text(f, "issuedOn"),
            serviceStart: text(f, "serviceStart"),
            serviceEnd: text(f, "serviceEnd"),
            totalCents: amount(f, "total"),
            recurringCents: amount(f, "recurring"),
            reference: text(f, "reference"),
          }))}
        >
          <Field
            label="Unique invoice / remittance line reference"
            name="externalId"
          />
          <label>
            RJO customer
            <select name="customerId" required>
              <option value="">Choose matched customer</option>
              {data.links
                .filter((l) => l.provider === "rjo")
                .map((l) => (
                  <option key={l.external_id} value={l.external_id}>
                    {data.accounts.find((a) => a.id === l.company_id)?.name} ·{" "}
                    {l.external_id}
                  </option>
                ))}
            </select>
          </label>
          <Field label="Invoice date" name="issuedOn" type="date" />
          <Field label="Service starts" name="serviceStart" type="date" />
          <Field
            label="Service ends (exclusive)"
            name="serviceEnd"
            type="date"
          />
          <Field label="Invoice total ($)" name="total" type="number" />
          <Field
            label="Recurring amount, excluding tax ($)"
            name="recurring"
            type="number"
          />
          <Field label="Remittance / statement reference" name="reference" />
          <button disabled={busy} className="button primary">
            Record RJO invoice
          </button>
        </form>
      </Group>
      <Group title="Standalone Stripe receipts">
        <p>
          Confirmed payments received outside an invoice. Review service dates
          and recurring amounts against the agreement.
        </p>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th>Receipt</th>
                <th>Amount</th>
                <th>Classification</th>
              </tr>
            </thead>
            <tbody>
              {data.receipts.map((r) => (
                <tr key={r.charge_id}>
                  <td>{r.company_name}</td>
                  <td>
                    {r.reference}
                    <div className="revenue-muted">{r.charge_id}</div>
                  </td>
                  <td>{dollars(r.unallocated_cents)}</td>
                  <td>{r.classification}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!!data.receipts.length && (
          <form
            className="revenue-form"
            onSubmit={submit("revenue/receipt-review", (f) => ({
              id: text(f, "id"),
              classification: text(f, "classification"),
              recurringCents: amount(f, "recurring"),
              serviceStart: nullable(f, "serviceStart"),
              serviceEnd: nullable(f, "serviceEnd"),
              reason: text(f, "reason"),
            }))}
          >
            <label>
              Receipt
              <select name="id" required>
                <option value="">Choose receipt</option>
                {data.receipts.map((r) => (
                  <option key={r.charge_id} value={r.charge_id}>
                    {r.company_name} · {dollars(r.unallocated_cents)} ·{" "}
                    {r.charge_id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Classification
              <select name="classification">
                <option value="other">Setup / other</option>
                <option value="recurring">Recurring service</option>
              </select>
            </label>
            <Field
              label="Recurring portion, excluding tax ($)"
              name="recurring"
              type="number"
              value={0}
            />
            <Field
              label="Service starts"
              name="serviceStart"
              type="date"
              required={false}
            />
            <Field
              label="Service ends (exclusive)"
              name="serviceEnd"
              type="date"
              required={false}
            />
            <Field
              label="Supporting agreement or source evidence"
              name="reason"
            />
            <button className="button" disabled={busy}>
              Save receipt classification
            </button>
          </form>
        )}
      </Group>
      <Group title="RJO remittance statements">
        {data.remittances.map((r) => (
          <section key={r.external_id}>
            <h3>
              {r.month} · {dollars(r.amount_cents)}
            </h3>
            <p>
              {r.reference} ·{" "}
              {r.check_id
                ? "Check linked"
                : "Awaiting check and clearing evidence"}
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Invoice</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {r.lines.map((line, index) => (
                    <tr key={index}>
                      <td>{line.companyName}</td>
                      <td>{line.invoice}</td>
                      <td>{dollars(line.cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!r.check_id && (
              <form
                className="revenue-form"
                onSubmit={submit("revenue/remittance-check", (f) => ({
                  externalId: r.external_id,
                  checkId: text(f, "checkId"),
                }))}
              >
                <label>
                  Matching received check
                  <select name="checkId" required>
                    <option value="">Choose a recorded check</option>
                    {data.checks
                      .filter(
                        (c) =>
                          c.amount_cents === r.amount_cents && !c.returned_on,
                      )
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.check_number}
                        </option>
                      ))}
                  </select>
                </label>
                <button className="button" disabled={busy}>
                  Link check to statement
                </button>
              </form>
            )}
          </section>
        ))}
        {!data.remittances.length && <p>No remittance statements imported.</p>}
      </Group>
      <Group title="Receive an RJO check">
        <form
          className="revenue-form"
          onSubmit={submit("revenue/check", (f) => ({
            checkNumber: text(f, "checkNumber"),
            amountCents: amount(f, "amount"),
            receivedOn: text(f, "receivedOn"),
            reference: text(f, "reference"),
          }))}
        >
          <Field label="Check number" name="checkNumber" />
          <Field label="Check total ($)" name="amount" type="number" />
          <Field label="Received date" name="receivedOn" type="date" />
          <Field label="Remittance reference" name="reference" />
          <button className="button primary" disabled={busy}>
            Record received check
          </button>
        </form>
      </Group>
      <form
        className="revenue-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          refresh().catch((err) => setError(err.message));
        }}
      >
        <label>
          Find invoices and checks
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Account, customer ID, invoice or check reference"
            maxLength={200}
          />
        </label>
        <button className="button" disabled={busy}>
          Search records
        </button>
        <p className="revenue-muted">
          Showing up to 500 matching invoices and checks, newest first. Report
          totals include all records.
        </p>
      </form>
      <section className="panel">
        <div className="panel-head">
          <h2>RJO checks</h2>
          <span>{data.checks.length} checks</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Check</th>
                <th>Received</th>
                <th>Amount</th>
                <th>Allocated</th>
                <th>Unallocated</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.checks.map((c) => (
                <tr key={c.id}>
                  <td>{c.check_number}</td>
                  <td>{c.received_on}</td>
                  <td>{dollars(c.amount_cents)}</td>
                  <td>{dollars(c.allocated_cents)}</td>
                  <td>{dollars(c.amount_cents - c.allocated_cents)}</td>
                  <td>
                    {c.returned_on
                      ? "Returned"
                      : c.cleared_on
                        ? "Cleared"
                        : c.deposited_on
                          ? "Deposited"
                          : "Received"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!data.checks.length && (
          <p className="report-note">No RJO checks recorded.</p>
        )}
      </section>
      <Group title="Allocate a check to customer invoices">
        <form
          className="revenue-form"
          onSubmit={submit("revenue/allocate", (f) => ({
            checkId: text(f, "checkId"),
            invoiceId: text(f, "invoiceId"),
            amountCents: amount(f, "amount"),
          }))}
        >
          <label>
            Check
            <select name="checkId" required>
              <option value="">Choose check</option>
              {data.checks
                .filter((c) => !c.returned_on)
                .map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.check_number} ·{" "}
                    {dollars(c.amount_cents - c.allocated_cents)} unallocated
                  </option>
                ))}
            </select>
          </label>
          <label>
            RJO invoice
            <select name="invoiceId" required>
              <option value="">Choose invoice</option>
              {data.invoices
                .filter((i) => i.provider === "rjo" || i.rjo_customer)
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.company_name} · {i.external_id} ·{" "}
                    {dollars(i.remaining_cents)} unpaid
                  </option>
                ))}
            </select>
          </label>
          <Field
            label="Amount assigned to this invoice ($)"
            name="amount"
            type="number"
          />
          <button className="button primary" disabled={busy}>
            Allocate payment
          </button>
        </form>
      </Group>
      <Group title="Record a deposit, clearing, or returned check">
        <label>
          Check
          <select value={checkId} onChange={(e) => setCheckId(e.target.value)}>
            <option value="">Choose check</option>
            {data.checks.map((c) => (
              <option key={c.id} value={c.id}>
                {c.check_number}
              </option>
            ))}
          </select>
        </label>
        {check && (
          <form
            key={`${check.id}:${check.cleared_on}:${check.returned_on}`}
            className="revenue-form"
            onSubmit={submit("revenue/check-status", (f) => ({
              checkId: check.id,
              depositedOn: nullable(f, "depositedOn"),
              clearedOn: nullable(f, "clearedOn"),
              returnedOn: nullable(f, "returnedOn"),
            }))}
          >
            <Field
              label="Deposited date"
              name="depositedOn"
              type="date"
              required={false}
              value={check.deposited_on || ""}
            />
            <Field
              label="Cleared date"
              name="clearedOn"
              type="date"
              required={false}
              value={check.cleared_on || ""}
            />
            <Field
              label="Returned date (if applicable)"
              name="returnedOn"
              type="date"
              required={false}
              value={check.returned_on || ""}
            />
            <button disabled={busy} className="button primary">
              Save check status
            </button>
          </form>
        )}
      </Group>
      <Group title="Review invoice classification">
        <label>
          Invoice
          <select
            value={reviewId}
            onChange={(e) => setReviewId(e.target.value)}
          >
            <option value="">Choose invoice</option>
            {data.invoices.map((i) => (
              <option key={i.id} value={i.id}>
                {i.company_name || i.customer_id} · {i.external_id} ·{" "}
                {i.classification}
              </option>
            ))}
          </select>
        </label>
        {invoice && (
          <form
            key={invoice.id}
            className="revenue-form"
            onSubmit={submit("revenue/invoice-review", (f) => ({
              id: invoice.id,
              classification: text(f, "classification"),
              recurringCents: amount(f, "recurring"),
              serviceStart: text(f, "start"),
              serviceEnd: text(f, "end"),
              reason: text(f, "reason"),
            }))}
          >
            <p>{invoice.review_reason}</p>
            <label>
              Classification
              <select
                name="classification"
                defaultValue={
                  invoice.classification === "other" ? "other" : "recurring"
                }
              >
                <option value="recurring">Recurring</option>
                <option value="other">Setup / other</option>
              </select>
            </label>
            <Field
              label="Recurring amount, excluding tax ($)"
              type="number"
              name="recurring"
              value={invoice.recurring_cents / 100}
            />
            <Field
              label="Service starts"
              type="date"
              name="start"
              value={invoice.service_start || ""}
            />
            <Field
              label="Service ends (exclusive)"
              type="date"
              name="end"
              value={invoice.service_end || ""}
            />
            <Field label="Evidence for classification" name="reason" />
            <button className="button primary" disabled={busy}>
              Save reviewed classification
            </button>
          </form>
        )}
      </Group>
      <Group title="Import verified 2026 history">
        <p>
          Import account ownership, billing links, RJO invoices, checks and
          allocations from the documented JSON format. Stripe history comes from
          the sync above.
        </p>
        <label>
          History file
          <input
            type="file"
            accept=".json,application/json"
            onChange={async (e) => {
              setPreview(null);
              setHistory(null);
              setError("");
              try {
                const file = e.target.files?.[0];
                if (file) {
                  if (file.size > 3500000)
                    throw new Error(
                      "Split this import into files under 3.5 MB.",
                    );
                  setHistory(JSON.parse(await file.text()));
                }
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          />
        </label>
        <div className="revenue-tabs">
          <button
            className="button"
            disabled={!history || busy}
            onClick={async () => {
              const result = await save(
                "revenue/history-preview",
                { history },
                "Preview complete. No history written.",
              );
              setPreview(result);
            }}
          >
            Preview import
          </button>
          <button
            className="button primary"
            disabled={!preview || preview.alreadyImported || busy}
            onClick={async () => {
              const result = await save(
                "revenue/history-apply",
                { history, fingerprint: preview?.fingerprint },
                "History imported. Repeating this file will not duplicate records.",
              );
              if (result) setPreview(result);
            }}
          >
            Apply reviewed import
          </button>
        </div>
        {preview && (
          <p>
            {Object.entries(preview.counts)
              .map(([key, count]) => `${count} ${key}`)
              .join(" · ")}
            {preview.alreadyImported ? " · Already imported" : ""}
          </p>
        )}
      </Group>
    </div>
  );
}
