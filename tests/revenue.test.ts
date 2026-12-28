import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { Pool } from "pg";
import type { User } from "../src/lib/types";
import type { RevenueEntry } from "../src/lib/revenue";
import { signedCash, recurringCash, reportingMonth } from "../src/lib/revenue";

const schema = `revenue_test_${randomUUID().replaceAll("-", "")}`;
process.env.DATABASE_SCHEMA = schema;
process.env.APP_URL = "http://localhost:3017";
const owner: User = {
  id: randomUUID(),
  name: "Owner",
  email: "owner@example.test",
  role: "admin",
};
const admin: User = {
  id: randomUUID(),
  name: "Other admin",
  email: "admin@example.test",
  role: "admin",
};
const sales: User = {
  id: randomUUID(),
  name: "Sales",
  email: "sales@example.test",
  role: "sales",
};
process.env.FINANCE_OWNER_USER_ID = owner.id;
let db: (typeof import("../src/server/db"))["db"];
let ledger: typeof import("../src/server/revenue-ledger");
let reports: typeof import("../src/server/revenue-reports");
let comp: typeof import("../src/server/compensation");
let auth: typeof import("../src/server/auth");
let routes: typeof import("../src/app/api/[...path]/route");
let transaction: (typeof import("../src/server/db"))["transaction"];
const company = randomUUID(),
  second = randomUUID();
before(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.end();
  ({ db, transaction } = await import("../src/server/db"));
  ledger = await import("../src/server/revenue-ledger");
  reports = await import("../src/server/revenue-reports");
  comp = await import("../src/server/compensation");
  auth = await import("../src/server/auth");
  routes = await import("../src/app/api/[...path]/route");
  await (await import("../scripts/migrate")).migrate();
  for (const u of [owner, admin, sales])
    await db.query(
      "INSERT INTO users(id,name,email,role) VALUES($1,$2,$3,$4)",
      [u.id, u.name, u.email, u.role],
    );
  for (const [id, name] of [
    [company, "Verified account"],
    [second, "Other account"],
  ])
    await db.query(
      "INSERT INTO companies(id,name,owner_id,lifecycle) VALUES($1,$2,$3,'active')",
      [id, name, admin.id],
    );
  await transaction((tx) =>
    ledger.saveProfile(
      tx,
      {
        companyId: company,
        sellerId: sales.id,
        managerId: admin.id,
        soldOn: "2026-01-10",
        firstServiceOn: "2026-02-01",
        activeFrom: "2026-02-01",
        activeUntil: null,
        verified: true,
        evidence: "Original signed service record",
      },
      owner,
    ),
  );
});
after(async () => {
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
});
async function request(path: string, user: User, body?: unknown) {
  const cookie = (await auth.createSession(user.id)).split(";")[0];
  const req = new Request(`http://localhost:3017/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie,
      origin: "http://localhost:3017",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (body === undefined ? routes.GET : routes.POST)(req, {
    params: Promise.resolve({ path: path.split("?")[0].split("/") }),
  });
}
const baseEntry: RevenueEntry = {
  id: "e",
  company_id: company,
  company_name: "Verified account",
  provider: "stripe",
  external_id: "source",
  kind: "payment",
  amount_cents: 50000,
  occurred_at: "2026-03-05T12:00:00Z",
  status: "confirmed",
  payment_reference: "ch_1",
  source_reference: "ch_1",
  invoice_reference: "in_1",
  service_start: "2026-02-01",
  service_end: "2026-03-01",
  classification: "recurring",
  recurring_cents: 50000,
  total_cents: 50000,
  seller_id: sales.id,
  sold_on: "2026-01-10",
  first_service_on: "2026-02-01",
  active_from: "2026-02-01",
  active_until: null,
  verified: true,
};
test("private adjustment retries preserve one record and reject changed reuse", async () => {
  const input = {
    requestId: randomUUID(),
    userId: admin.id,
    month: "2026-08",
    amountCents: 250,
    reason: "Documented adjustment with durable retry identity",
    sourceStatementId: null,
  };
  const saved = await Promise.all([
    request("owner/adjustment", owner, input),
    request("owner/adjustment", owner, input),
  ]);
  assert.deepEqual(
    saved.map((r) => r.status),
    [200, 200],
  );
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::integer count FROM private_compensation_adjustments WHERE id=$1",
        [input.requestId],
      )
    ).rows[0].count,
    1,
  );
  assert.equal(
    (await request("owner/adjustment", owner, { ...input, amountCents: 500 }))
      .status,
    409,
  );
  assert.equal(
    (
      await db.query(
        "SELECT amount_cents FROM private_compensation_adjustments WHERE id=$1",
        [input.requestId],
      )
    ).rows[0].amount_cents,
    250,
  );
});
test("credits and failed payments never become cash; month boundaries use Central time", () => {
  assert.equal(signedCash({ ...baseEntry, kind: "credit" }), 0);
  assert.equal(signedCash({ ...baseEntry, kind: "credit_adjustment" }), 0);
  assert.equal(signedCash({ ...baseEntry, status: "failed" }), 0);
  assert.equal(signedCash({ ...baseEntry, kind: "refund" }), -50000);
  assert.equal(recurringCash({ ...baseEntry, total_cents: 55000 }), 45455);
  assert.equal(reportingMonth(new Date("2026-03-01T05:59:59Z")), "2026-02");
  assert.equal(reportingMonth(new Date("2026-03-01T06:00:00Z")), "2026-03");
});
test("late first-month payments retain first-month rate; later months use residual; refunds reverse original rate", () => {
  const plans = [
    {
      id: "p",
      user_id: sales.id,
      kind: "sales" as const,
      effective_month: "2026-01",
      cohort_start: "2026-01-01",
      first_month_bps: 10000,
      residual_bps: 500,
      bonus_cents: null,
    },
  ];
  assert.equal(comp.salesLines([baseEntry], plans).lines[0].amount, 50000);
  assert.equal(
    comp.salesLines(
      [
        {
          ...baseEntry,
          service_start: "2026-03-01",
          service_end: "2026-04-01",
        },
      ],
      plans,
    ).lines[0].amount,
    2500,
  );
  assert.equal(
    comp.salesLines(
      [
        {
          ...baseEntry,
          kind: "refund",
          amount_cents: 10000,
          active_until: "2026-02-28",
        },
      ],
      plans,
    ).lines[0].amount,
    -10000,
  );
  assert.equal(
    comp.salesLines([{ ...baseEntry, service_end: "2027-02-01" }], plans).held
      .length,
    1,
  );
  assert.equal(
    comp.salesLines([{ ...baseEntry, verified: false }], plans).held.length,
    1,
  );
});
test("Stripe refund allocation conserves cents across invoices and unapplied amounts", async () => {
  const { apportioned } = await import("../src/server/revenue-stripe");
  const result = apportioned(
    101,
    [
      { id: "a", amount: 100 },
      { id: "b", amount: 100 },
    ],
    300,
  );
  assert.equal(
    [...result.values()].reduce((a, b) => a + b, 0),
    101,
  );
  assert.equal(result.get("a"), 34);
  assert.equal(result.get("b"), 34);
  assert.throws(() => apportioned(100, [{ id: "a", amount: 200 }], 100));
});
test("private endpoints deny another administrator and sales users, and fail closed when owner is unset", async () => {
  for (const u of [admin, sales]) {
    assert.equal((await request("owner/plans", u)).status, 404);
    assert.equal(
      (await request("owner/plan", u, { userId: sales.id })).status,
      404,
    );
    assert.equal(
      (await request(`owner/compensation?month=2026-03&userId=${sales.id}`, u))
        .status,
      404,
    );
  }
  const previous = process.env.FINANCE_OWNER_USER_ID;
  delete process.env.FINANCE_OWNER_USER_ID;
  assert.equal((await request("owner/plans", owner)).status, 404);
  process.env.FINANCE_OWNER_USER_ID = previous;
  assert.equal((await request("owner/plans", owner)).status, 200);
});
test("billing management and history import deny sales users", async () => {
  assert.equal((await request("revenue/manage", sales)).status, 403);
  assert.equal(
    (await request("revenue/history-apply", sales, { history: {} })).status,
    403,
  );
});
test("RJO checks do not count before clearing, cannot overallocate, and reverse when returned", async () => {
  await transaction((tx) =>
    ledger.saveLink(
      tx,
      { provider: "rjo", externalId: "rjo-1", companyId: company },
      owner,
    ),
  );
  const invoice = await transaction((tx) =>
    ledger.addRjoInvoice(
      tx,
      {
        externalId: "RJO-FEB",
        customerId: "rjo-1",
        issuedOn: "2026-02-01",
        serviceStart: "2026-02-01",
        serviceEnd: "2026-03-01",
        totalCents: 50000,
        recurringCents: 50000,
        reference: "RJO February statement",
      },
      owner,
    ),
  );
  const check = await transaction((tx) =>
    ledger.addCheck(
      tx,
      {
        checkNumber: "100",
        amountCents: 70000,
        receivedOn: "2026-02-15",
        reference: "RJO remittance #100",
      },
      owner,
    ),
  );
  await transaction((tx) =>
    ledger.allocateCheck(
      tx,
      { checkId: check, invoiceId: invoice, amountCents: 40000 },
      owner,
    ),
  );
  assert.equal(
    (await reports.revenueReport("2026-02", owner)).totals.collected,
    0,
  );
  await transaction((tx) =>
    ledger.allocateCheck(
      tx,
      { checkId: check, invoiceId: invoice, amountCents: 40000 },
      owner,
    ),
  );
  await assert.rejects(
    transaction((tx) =>
      ledger.allocateCheck(
        tx,
        { checkId: check, invoiceId: invoice, amountCents: 50000 },
        owner,
      ),
    ),
    /different amount/,
  );
  const otherCheck = await transaction((tx) =>
    ledger.addCheck(
      tx,
      {
        checkNumber: "101",
        amountCents: 50000,
        receivedOn: "2026-02-15",
        reference: "RJO remittance #101",
      },
      owner,
    ),
  );
  await assert.rejects(
    transaction((tx) =>
      ledger.allocateCheck(
        tx,
        { checkId: otherCheck, invoiceId: invoice, amountCents: 20000 },
        owner,
      ),
    ),
    /exceeds/,
  );
  await transaction((tx) =>
    ledger.updateCheck(
      tx,
      {
        checkId: check,
        depositedOn: "2026-02-16",
        clearedOn: "2026-02-18",
        returnedOn: null,
      },
      owner,
    ),
  );
  const beforeReturn = await reports.revenueReport("2026-02", owner);
  assert.equal(beforeReturn.totals.collected, 40000);
  assert.equal(beforeReturn.totals.payments, 1);
  assert.equal(beforeReturn.totals.unpaid, 10000);
  await assert.rejects(
    transaction((tx) =>
      ledger.updateCheck(
        tx,
        {
          checkId: check,
          depositedOn: "2026-02-16",
          clearedOn: null,
          returnedOn: null,
        },
        owner,
      ),
    ),
    /immutable/,
  );
  await transaction((tx) =>
    ledger.updateCheck(
      tx,
      {
        checkId: check,
        depositedOn: "2026-02-16",
        clearedOn: "2026-02-18",
        returnedOn: "2026-03-02",
      },
      owner,
    ),
  );
  assert.equal(
    (await reports.revenueReport("2026-03", owner)).totals.net,
    -40000,
  );
  assert.equal(
    (await reports.revenueReport("2026-02", owner)).totals.collected,
    40000,
  );
});
test("historical import preview rolls back and applying twice is idempotent", async () => {
  const history = ledger.historyInput.parse({
    links: [{ provider: "rjo", externalId: "rjo-history", companyId: second }],
    invoices: [
      {
        externalId: "H-1",
        customerId: "rjo-history",
        issuedOn: "2026-05-01",
        serviceStart: "2026-05-01",
        serviceEnd: "2026-06-01",
        totalCents: 10000,
        recurringCents: 10000,
        reference: "Historical RJO statement",
      },
    ],
    checks: [
      {
        checkNumber: "H-CHECK",
        amountCents: 10000,
        receivedOn: "2026-05-10",
        depositedOn: "2026-05-11",
        clearedOn: "2026-05-13",
        reference: "Historical remittance",
      },
    ],
    allocations: [
      { checkNumber: "H-CHECK", invoiceReference: "H-1", amountCents: 10000 },
    ],
  });
  const preview = await ledger.importHistory(history, owner);
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM revenue_checks WHERE check_number='H-CHECK'",
      )
    ).rowCount,
    0,
  );
  await assert.rejects(
    ledger.importHistory(history, owner, true, "wrong"),
    /Preview/,
  );
  await ledger.importHistory(history, owner, true, preview.fingerprint);
  assert.equal(
    (await ledger.importHistory(history, owner, true, preview.fingerprint))
      .alreadyImported,
    true,
  );
  assert.equal(
    (await reports.revenueReport("2026-05", owner)).totals.collected,
    10000,
  );
});
test("failed import is atomic and billing links cannot silently reassign an account", async () => {
  await assert.rejects(
    transaction((tx) =>
      ledger.saveLink(
        tx,
        { provider: "rjo", externalId: "rjo-1", companyId: second },
        owner,
      ),
    ),
    /another account/,
  );
  const input = ledger.historyInput.parse({
    checks: [
      {
        checkNumber: "ROLLBACK",
        amountCents: 100,
        receivedOn: "2026-01-01",
        reference: "Bad import test",
      },
    ],
    allocations: [
      {
        checkNumber: "ROLLBACK",
        invoiceReference: "MISSING",
        amountCents: 100,
      },
    ],
  });
  await assert.rejects(ledger.importHistory(input, owner), /unknown/);
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM revenue_checks WHERE check_number='ROLLBACK'",
      )
    ).rowCount,
    0,
  );
});
test("contract snapshot stays distinct from period activity and cash for the selected seller", async () => {
  await transaction(async (tx) => {
    await tx.query(
      "UPDATE companies SET lifecycle='churned',current_mrr_cents=32100 WHERE id=$1",
      [company],
    );
    const report = await reports.revenueReport(
      "2026-02",
      sales,
      sales.id,
      "either",
      "all",
      tx,
    );
    const row = report.rows.find((r) => r.companyId === company)!;
    assert.equal(row.active, true);
    assert.equal(row.lifecycle, "churned");
    assert.equal(row.currentMrrCents, 32100);
    assert.equal(
      report.rows.some((r) => r.companyId === second),
      false,
    );
    await tx.query(
      "UPDATE companies SET lifecycle='active',current_mrr_cents=NULL WHERE id=$1",
      [company],
    );
  });
});
test("team reports contain no private plans or payouts; a salesperson cannot request another person", async () => {
  const saved = await request("owner/plan", owner, {
    userId: sales.id,
    kind: "sales",
    effectiveMonth: "2026-01",
    firstMonthBps: 10000,
    residualBps: 777,
    bonusCents: null,
    cohortStart: "2026-01-01",
  });
  assert.equal(saved.status, 200, await saved.text());
  const response = await request("revenue/report?month=2026-02", sales);
  assert.equal(response.status, 200);
  const body = await response.text();
  for (const word of [
    "residual",
    "bonus",
    "commission",
    "compensation",
    "first_month_bps",
  ])
    assert.equal(body.includes(word), false, word);
  // Random UUIDs can contain "777"; only the numeric private rate is evidence
  // of a leak. Inspect JSON values instead of matching digits inside IDs.
  const hasPrivateRate = (value: unknown): boolean =>
    value === 777 ||
    (value !== null &&
      typeof value === "object" &&
      Object.values(value).some(hasPrivateRate));
  assert.equal(hasPrivateRate(JSON.parse(body)), false);
  assert.equal(
    (await request(`revenue/report?month=2026-02&owner=${admin.id}`, sales))
      .status,
    403,
  );
  const workspace = await (
    await import("../src/server/domain")
  ).getWorkspace(admin);
  assert.equal(JSON.stringify(workspace).includes("residual_bps"), false);
});
test("payout records are owner-only, bounded to finalized amounts, and append-only", async () => {
  const statement = randomUUID();
  await db.query(
    "INSERT INTO private_compensation_statements(id,user_id,month,total_cents,snapshot,reconciliation_note,created_by) VALUES($1,$2,'2026-06',10000,'{}','Test reconciliation verified',$3)",
    [statement, sales.id, owner.id],
  );
  const body = {
    statementId: statement,
    amountCents: 6000,
    paidOn: "2026-07-01",
    reference: "Payroll A",
  };
  assert.equal((await request("owner/payout", admin, body)).status, 404);
  assert.equal((await request("owner/payout", owner, body)).status, 200);
  assert.equal(
    (
      await request("owner/payout", owner, {
        ...body,
        amountCents: 5000,
        reference: "Payroll B",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("owner/plan", owner, {
        userId: sales.id,
        kind: "sales",
        effectiveMonth: "2026-01",
      })
    ).status,
    409,
  );
});

test("returned checks that never cleared do not create negative cash", async () => {
  const invoice = await transaction((tx) =>
    ledger.addRjoInvoice(
      tx,
      {
        externalId: "BOUNCED",
        customerId: "rjo-1",
        issuedOn: "2026-08-01",
        serviceStart: "2026-08-01",
        serviceEnd: "2026-09-01",
        totalCents: 1000,
        recurringCents: 1000,
        reference: "August statement",
      },
      owner,
    ),
  );
  const check = await transaction((tx) =>
    ledger.addCheck(
      tx,
      {
        checkNumber: "BOUNCED",
        amountCents: 1000,
        receivedOn: "2026-08-02",
        reference: "Returned without clearing",
      },
      owner,
    ),
  );
  await transaction((tx) =>
    ledger.allocateCheck(
      tx,
      { checkId: check, invoiceId: invoice, amountCents: 1000 },
      owner,
    ),
  );
  await transaction((tx) =>
    ledger.updateCheck(
      tx,
      {
        checkId: check,
        depositedOn: "2026-08-03",
        clearedOn: null,
        returnedOn: "2026-08-05",
      },
      owner,
    ),
  );
  const report = await reports.revenueReport("2026-08", owner);
  assert.equal(report.totals.net, 0);
  assert.equal(report.totals.unpaid, 1000);
  await assert.rejects(
    transaction((tx) =>
      ledger.updateCheck(
        tx,
        {
          checkId: check,
          depositedOn: "2026-08-03",
          clearedOn: "2026-08-04",
          returnedOn: "2026-08-05",
        },
        owner,
      ),
    ),
    /cannot later/,
  );
});

test("Stripe backfill reads all pages, counts proven cash only, preserves credit reversals and replays safely", async () => {
  const { syncStripeRevenue } = await import("../src/server/revenue-stripe");
  const timestamp = (date: string) => Date.parse(date + "T12:00:00Z") / 1000;
  const each = async function* (items: unknown[]) {
    for (const item of items) yield item;
  };
  const invoice = {
    id: "in_fixture",
    customer: "cus_fixture",
    currency: "usd",
    livemode: false,
    total: 50000,
    total_excluding_tax: 50000,
    amount_remaining: 0,
    amount_paid: 40000,
    created: timestamp("2026-10-01"),
    number: "TEST-OCT",
    status: "paid",
    status_transitions: { finalized_at: timestamp("2026-10-01") },
  };
  const payment = {
    id: "ip_fixture",
    amount_paid: 40000,
    amount_requested: 40000,
    status: "paid",
    payment: { type: "payment_intent", payment_intent: "pi_fixture" },
    status_transitions: { paid_at: timestamp("2026-10-05") },
  };
  const originalEnv = {
    account: process.env.REVENUE_STRIPE_ACCOUNT_ID,
    mode: process.env.REVENUE_STRIPE_LIVEMODE,
  };
  process.env.REVENUE_STRIPE_ACCOUNT_ID = "acct_fixture";
  process.env.REVENUE_STRIPE_LIVEMODE = "false";
  await transaction((tx) =>
    ledger.saveLink(
      tx,
      { provider: "stripe", externalId: "cus_fixture", companyId: company },
      owner,
    ),
  );
  const fixture = {
    accounts: { retrieve: async () => ({ id: "acct_fixture" }) },
    invoices: {
      list: (options: { customer: string }) => {
        assert.equal(options.customer, "cus_fixture");
        return each([
          invoice,
          {
            ...invoice,
            id: "in_failed",
            amount_paid: 0,
            amount_remaining: 50000,
            status: "open",
          },
          { ...invoice, id: "in_cashless", amount_paid: 50000 },
        ]);
      },
      listLineItems: () =>
        each([
          {
            amount: 50000,
            parent: { subscription_item_details: { proration: false } },
            period: {
              start: timestamp("2026-10-01"),
              end: timestamp("2026-11-01"),
            },
          },
        ]),
    },
    creditNotes: {
      list: ({ invoice: id }: { invoice: string }) =>
        each(
          id === "in_fixture"
            ? [
                {
                  id: "cn_fixture",
                  number: "CN-TEST",
                  total: 10000,
                  created: timestamp("2026-10-02"),
                  status: "void",
                  voided_at: timestamp("2026-11-02"),
                },
              ]
            : [],
        ),
    },
    invoicePayments: {
      list: (options: { invoice?: string }) =>
        each(
          options.invoice === "in_failed"
            ? [
                {
                  ...payment,
                  id: "ip_failed",
                  amount_paid: 0,
                  status: "open",
                  payment: {
                    type: "payment_intent",
                    payment_intent: "pi_failed",
                  },
                },
              ]
            : options.invoice === "in_cashless"
              ? []
              : [payment],
        ),
    },
    paymentIntents: {
      retrieve: async (id: string) => ({
        latest_charge: id === "pi_failed" ? "ch_failed" : "ch_fixture",
      }),
    },
    charges: {
      list: () => each([]),
      retrieve: async (id: string) => ({
        id,
        amount_captured: id === "ch_failed" ? 0 : 40000,
        status: id === "ch_failed" ? "failed" : "succeeded",
        paid: id !== "ch_failed",
        captured: id !== "ch_failed",
        created: timestamp("2026-10-05"),
        balance_transaction:
          id === "ch_failed"
            ? null
            : { id: "txn_payment", created: timestamp("2026-10-05") },
      }),
    },
    refunds: {
      list: () =>
        each([
          {
            id: "re_fixture",
            amount: 5000,
            status: "succeeded",
            created: timestamp("2026-11-03"),
            balance_transaction: "txn_refund",
          },
        ]),
    },
    balanceTransactions: {
      retrieve: async () => ({ created: timestamp("2026-11-03") }),
    },
    disputes: { list: () => each([]) },
    customers: {
      listBalanceTransactions: () =>
        each([
          {
            id: "cb_manual",
            type: "adjustment",
            amount: -2500,
            currency: "usd",
            created: timestamp("2026-11-04"),
          },
          {
            id: "cb_creditnote",
            type: "credit_note",
            amount: -10000,
            currency: "usd",
            created: timestamp("2026-10-02"),
          },
        ]),
    },
  };
  try {
    const source = fixture as unknown as Parameters<
      typeof syncStripeRevenue
    >[0];
    assert.equal((await syncStripeRevenue(source)).invoices, 3);
    // A stale reference from an earlier failed attempt must be corrected
    // on the existing invoice payment without another cash entry.
    const previous = await db.query(
      "UPDATE revenue_entries SET payment_reference='ch_earlier_failure' WHERE provider='stripe' AND external_id='ip_fixture' RETURNING id",
    );
    const interrupted = randomUUID();
    await db.query(
      "INSERT INTO revenue_sync_runs(id,status,source_account) VALUES($1,'running','acct_fixture')",
      [interrupted],
    );
    await syncStripeRevenue(source);
    assert.deepEqual(
      (
        await db.query(
          "SELECT id,payment_reference,status FROM revenue_entries WHERE provider='stripe' AND external_id='ip_fixture'",
        )
      ).rows,
      [
        {
          id: previous.rows[0].id,
          payment_reference: "ch_fixture",
          status: "confirmed",
        },
      ],
    );
    assert.equal(
      (
        await db.query("SELECT status FROM revenue_sync_runs WHERE id=$1", [
          interrupted,
        ])
      ).rows[0].status,
      "failed",
    );
    const oct = await reports.revenueReport("2026-10", owner),
      nov = await reports.revenueReport("2026-11", owner);
    assert.equal(oct.totals.collected, 40000);
    assert.equal(oct.totals.net, 40000);
    assert.equal(oct.totals.credits, 10000);
    assert.equal(oct.totals.payments, 1);
    assert.equal(nov.totals.net, -5000);
    assert.equal(nov.totals.credits, -7500);
    assert.equal(nov.totals.recurring, -5000);
    assert.equal(
      (await db.query("SELECT 1 FROM revenue_entries WHERE provider='stripe'"))
        .rowCount,
      5,
    );
    assert.equal(
      (
        await db.query(
          "SELECT classification FROM revenue_invoices WHERE external_id='in_cashless'",
        )
      ).rows[0].classification,
      "review",
    );
    const optimized = {
      ...fixture,
      invoices: {
        list: async function* () {
          for await (const i of fixture.invoices.list({
            customer: "cus_fixture",
          })) {
            const lines = [];
            for await (const line of fixture.invoices.listLineItems())
              lines.push(line);
            yield {
              ...(i as typeof invoice),
              lines: { data: lines, has_more: false },
            };
          }
        },
        listLineItems: () => {
          throw new Error("Complete embedded lines must not be fetched again");
        },
      },
      paymentIntents: {
        retrieve: async (id: string) => ({
          latest_charge: {
            ...(await fixture.charges.retrieve(
              id === "pi_failed" ? "ch_failed" : "ch_fixture",
            )),
            amount_refunded: 0,
            disputed: false,
          },
        }),
      },
      charges: {
        list: fixture.charges.list,
        retrieve: async () => {
          throw new Error("Expanded charge must not be fetched again");
        },
      },
      refunds: {
        list: () => {
          throw new Error("A charge with zero refunds must not fetch refunds");
        },
      },
      disputes: {
        list: () => {
          throw new Error("A charge with no dispute must not fetch disputes");
        },
      },
    };
    await syncStripeRevenue(optimized as unknown as typeof source);
    assert.equal(
      (await reports.revenueReport("2026-10", owner)).totals.collected,
      40000,
    );
    assert.equal((await reports.revenueReport("2026-11", owner)).totals.net, 0);
    await syncStripeRevenue(source);
    assert.equal(
      (await reports.revenueReport("2026-11", owner)).totals.net,
      -5000,
    );
    process.env.REVENUE_STRIPE_ACCOUNT_ID = "acct_wrong";
    await assert.rejects(syncStripeRevenue(source), /account mismatch/);
    assert.equal(
      (
        await db.query(
          "SELECT status FROM revenue_sync_runs ORDER BY started_at DESC LIMIT 1",
        )
      ).rows[0].status,
      "failed",
    );
  } finally {
    if (originalEnv.account)
      process.env.REVENUE_STRIPE_ACCOUNT_ID = originalEnv.account;
    else delete process.env.REVENUE_STRIPE_ACCOUNT_ID;
    if (originalEnv.mode)
      process.env.REVENUE_STRIPE_LIVEMODE = originalEnv.mode;
    else delete process.env.REVENUE_STRIPE_LIVEMODE;
  }
});

test("signed Stripe events deduplicate jobs and reject invalid signatures", async () => {
  const Stripe = (await import("stripe")).default;
  const client = new Stripe("sk_test_fixture");
  const { stripeRevenueWebhook } = await import("../src/server/revenue-stripe");
  process.env.REVENUE_STRIPE_SECRET_KEY = "sk_test_fixture";
  process.env.REVENUE_STRIPE_ACCOUNT_ID = "acct_fixture";
  process.env.REVENUE_STRIPE_WEBHOOK_SECRET = "whsec_fixture";
  process.env.REVENUE_STRIPE_LIVEMODE = "false";
  const payload = JSON.stringify({
    id: "evt_fixture",
    type: "invoice.paid",
    livemode: false,
    data: { object: { id: "in_fixture" } },
  });
  const signed = client.webhooks.generateTestHeaderString({
    payload,
    secret: "whsec_fixture",
  });
  const make = (signature: string) =>
    new Request("http://localhost/api/webhooks/revenue-stripe", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body: payload,
    });
  try {
    await assert.rejects(stripeRevenueWebhook(make("bad")), /signature/);
    assert.equal((await stripeRevenueWebhook(make(signed))).status, 200);
    assert.equal((await stripeRevenueWebhook(make(signed))).status, 200);
    assert.equal(
      (await db.query("SELECT 1 FROM jobs WHERE kind='revenue_stripe_sync'"))
        .rowCount,
      1,
    );
  } finally {
    for (const name of [
      "REVENUE_STRIPE_SECRET_KEY",
      "REVENUE_STRIPE_ACCOUNT_ID",
      "REVENUE_STRIPE_WEBHOOK_SECRET",
      "REVENUE_STRIPE_LIVEMODE",
    ])
      delete process.env[name];
  }
});

test("fixed operations bonus follows actual recurring growth and finalized statements retain snapshots", async () => {
  const plan = await request("owner/plan", owner, {
    userId: admin.id,
    kind: "operations",
    effectiveMonth: "2026-01",
    bonusCents: 25000,
  });
  assert.equal(plan.status, 200, await plan.text());
  assert.equal(
    (await comp.compensationPreview("2026-10", admin.id, owner)).total,
    25000,
  );
  assert.equal(
    (await comp.compensationPreview("2026-11", admin.id, owner)).total,
    0,
  );
  const premature = await request("owner/finalize", owner, {
    userId: sales.id,
    month: "2026-10",
    note: "Review still has unresolved records.",
  });
  assert.equal(premature.status, 409);
  await db.query(
    "UPDATE revenue_checks SET returned_on=received_on WHERE returned_on IS NULL AND cleared_on IS NULL",
  );
  await db.query(
    "UPDATE revenue_invoices SET classification='other' WHERE classification='review'",
  );
  await db.query(
    "INSERT INTO revenue_sync_runs(id,status,completed_at) VALUES($1,'completed',now())",
    [randomUUID()],
  );
  await transaction((tx) =>
    ledger.saveProfile(
      tx,
      {
        companyId: second,
        sellerId: admin.id,
        managerId: admin.id,
        soldOn: "2025-01-01",
        firstServiceOn: "2025-02-01",
        activeFrom: "2025-02-01",
        activeUntil: null,
        verified: true,
        evidence: "Verified legacy customer history",
      },
      owner,
    ),
  );
  const body = {
    userId: sales.id,
    month: "2026-10",
    note: "Fixture Stripe history and RJO sources reconciled.",
  };
  const results = await Promise.all([
    request("owner/finalize", owner, body),
    request("owner/finalize", owner, body),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const closed = await comp.compensationPreview("2026-10", sales.id, owner);
  assert.equal(closed.statement.total_cents, 3108);
  assert.equal(
    (
      await request("owner/adjustment", owner, {
        userId: sales.id,
        month: "2026-10",
        amountCents: 100,
        reason: "Cannot change closed statement",
        sourceStatementId: closed.statement.id,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("owner/adjustment", owner, {
        userId: sales.id,
        month: "2026-11",
        amountCents: -100,
        reason: "Documented correction next month",
        sourceStatementId: closed.statement.id,
      })
    ).status,
    200,
  );
  await db.query(
    "UPDATE revenue_entries SET amount_cents=30000 WHERE external_id='ip_fixture'",
  );
  const changed = await comp.compensationPreview("2026-10", sales.id, owner);
  assert.equal(changed.statement.total_cents, 3108);
  assert.equal(changed.changeSinceFinalized, -777);
});

test("overlapping history files replay already returned checks without reversing them twice", async () => {
  const history = ledger.historyInput.parse({
    checks: [
      {
        checkNumber: "100",
        amountCents: 70000,
        receivedOn: "2026-02-15",
        depositedOn: "2026-02-16",
        clearedOn: "2026-02-18",
        returnedOn: "2026-03-02",
        reference: "RJO remittance #100",
      },
    ],
    allocations: [
      { checkNumber: "100", invoiceReference: "RJO-FEB", amountCents: 40000 },
    ],
  });
  const preview = await ledger.importHistory(history, owner);
  await ledger.importHistory(history, owner, true, preview.fingerprint);
  assert.equal(
    (await reports.revenueReport("2026-03", owner)).totals.net,
    -40000,
  );
});

test("annual shared history and multiple members count each account and payment once", async () => {
  await db.query(
    "UPDATE revenue_accounts SET shared_seller_ids=$2,history_cohort='2026' WHERE company_id=$1",
    [company, [admin.id]],
  );
  const seller = await reports.revenueReport(
    "2026",
    owner,
    sales.id,
    "sold",
    "2026",
  );
  const shared = await reports.revenueReport(
    "2026",
    owner,
    admin.id,
    "sold",
    "2026",
  );
  const combined = await reports.revenueReport(
    "2026",
    owner,
    [sales.id, admin.id],
    "sold",
    "2026",
  );
  assert.equal(seller.rows.length, 1);
  assert.equal(shared.rows.length, 1);
  assert.equal(combined.rows.length, 1);
  assert.deepEqual(combined.totals, seller.totals);
  assert.equal(combined.trend.length, 12);
  assert.equal(
    combined.trend.reduce((s, m) => s + m.net, 0),
    combined.totals.net,
  );
  assert.equal(combined.trend.find((m) => m.month === "2026-03")!.net, -40000);
  assert.equal(
    (
      await request(
        `revenue/report?month=2026&owners=${sales.id}&owners=${admin.id}`,
        sales,
      )
    ).status,
    403,
  );
  const personal = await reports.revenueReport(
    "2026",
    { ...admin, role: "sales" },
    "all",
    "sold",
    "2026",
  );
  assert.equal(personal.rows[0].companyId, company);
  assert.equal(personal.totals.net, seller.totals.net);
  await assert.rejects(reports.revenueReport("2026-13", owner));
});

test("RJO checks can settle linked Stripe invoices without duplicating billing or overwriting Stripe balances", async () => {
  const invoice = randomUUID();
  await db.query(
    "INSERT INTO revenue_invoices(id,provider,external_id,customer_id,currency,issued_at,service_start,service_end,total_cents,remaining_cents,recurring_cents,classification,status,reference) VALUES($1,'stripe','in_rjo_check','cus_fixture','usd','2026-12-01T12:00:00Z','2026-12-01','2027-01-01',10000,10000,10000,'recurring','open','RJO-STRIPE')",
    [invoice],
  );
  const check = await transaction((tx) =>
    ledger.addCheck(
      tx,
      {
        checkNumber: "REAL-RJO-CHECK",
        amountCents: 10000,
        receivedOn: "2026-12-02",
        reference: "Source check remittance",
      },
      owner,
    ),
  );
  await transaction((tx) =>
    ledger.allocateCheck(
      tx,
      { checkId: check, invoiceId: invoice, amountCents: 10000 },
      owner,
    ),
  );
  assert.equal(
    (
      await db.query(
        "SELECT remaining_cents FROM revenue_invoices WHERE id=$1",
        [invoice],
      )
    ).rows[0].remaining_cents,
    10000,
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).totals.unpaid,
    10000,
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).totals.collected,
    0,
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).reconciliation
      .pendingChecks,
    10000,
  );
  await db.query(
    "INSERT INTO revenue_remittances(external_id,month,received_on,amount_cents,reference,lines) VALUES('statement-test','2026-12','2026-12-02',10000,'RJO source statement','[]')",
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).reconciliation
      .pendingChecks,
    20000,
  );
  assert.equal(
    (
      await request("revenue/remittance-check", admin, {
        externalId: "statement-test",
        checkId: check,
      })
    ).status,
    200,
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).reconciliation
      .pendingChecks,
    10000,
  );
  await transaction((tx) =>
    ledger.updateCheck(
      tx,
      {
        checkId: check,
        depositedOn: "2026-12-02",
        clearedOn: "2026-12-03",
        returnedOn: null,
      },
      owner,
    ),
  );
  const result = await reports.revenueReport("2026-12", owner);
  assert.equal(result.totals.collected, 10000);
  assert.equal(result.totals.payments, 1);
  assert.equal(result.reconciliation.pendingChecks, 0);
  assert.equal(result.totals.billed, 10000);
  assert.equal(result.totals.unpaid, 0);
  await transaction((tx) =>
    ledger.updateCheck(
      tx,
      {
        checkId: check,
        depositedOn: "2026-12-02",
        clearedOn: "2026-12-03",
        returnedOn: "2026-12-04",
      },
      owner,
    ),
  );
  assert.equal(
    (await reports.revenueReport("2026-12", owner)).totals.unpaid,
    10000,
  );
  assert.equal(
    (
      await db.query(
        "SELECT remaining_cents FROM revenue_invoices WHERE id=$1",
        [invoice],
      )
    ).rows[0].remaining_cents,
    10000,
  );
});

test("standalone Stripe money counts as cash without invented billing and deduplicates after invoice allocation", async () => {
  const { syncStandaloneStripeReceipts } =
    await import("../src/server/revenue-stripe");
  const each = async function* (items: unknown[]) {
    yield* items;
  };
  const at = Date.parse("2026-09-05T12:00:00Z") / 1000;
  const charge = {
    id: "ch_standalone",
    customer: "cus_standalone",
    currency: "usd",
    livemode: false,
    paid: true,
    captured: true,
    status: "succeeded",
    amount_captured: 50000,
    amount_refunded: 10000,
    disputed: false,
    created: at,
    balance_transaction: { created: at },
    payment_intent: "pi_standalone",
    description: "Setup receipt",
  };
  let allocated = false;
  const source = {
    charges: { list: () => each([charge]) },
    invoicePayments: {
      list: () =>
        each(allocated ? [{ id: "ip_standalone", amount_paid: 50000 }] : []),
    },
    refunds: {
      list: () =>
        each([
          {
            id: "re_standalone",
            amount: 10000,
            status: "succeeded",
            created: at + 86400,
            balance_transaction: null,
          },
        ]),
    },
    disputes: { list: () => each([]) },
  } as unknown as Parameters<typeof syncStandaloneStripeReceipts>[0];
  process.env.REVENUE_STRIPE_LIVEMODE = "false";
  await transaction((tx) =>
    ledger.saveLink(
      tx,
      { provider: "stripe", externalId: "cus_standalone", companyId: company },
      owner,
    ),
  );
  const before = await reports.revenueReport("2026-09", owner);
  await syncStandaloneStripeReceipts(source, ["cus_standalone"]);
  await syncStandaloneStripeReceipts(source, ["cus_standalone"]);
  const receipt = await reports.revenueReport("2026-09", owner);
  assert.equal(receipt.totals.collected - before.totals.collected, 50000);
  assert.equal(receipt.totals.net - before.totals.net, 40000);
  assert.equal(receipt.totals.recurring - before.totals.recurring, 0);
  assert.equal(receipt.totals.billed, before.totals.billed);
  assert.equal(receipt.totals.payments - before.totals.payments, 1);
  assert.equal(receipt.reconciliation.receiptReviewCount, 1);
  const review = {
    id: "ch_standalone",
    classification: "recurring",
    recurringCents: 50000,
    serviceStart: "2026-09-01",
    serviceEnd: "2026-10-01",
    reason: "Verified monthly service agreement",
  };
  assert.equal(
    (await request("revenue/receipt-review", sales, review)).status,
    403,
  );
  assert.equal(
    (
      await request("revenue/receipt-review", owner, {
        ...review,
        recurringCents: 60000,
      })
    ).status,
    400,
  );
  assert.equal(
    (await request("revenue/receipt-review", owner, review)).status,
    200,
  );
  assert.equal(
    (await reports.revenueReport("2026-09", owner)).totals.recurring -
      before.totals.recurring,
    40000,
  );
  const invoice = randomUUID();
  await db.query(
    "INSERT INTO revenue_invoices(id,provider,external_id,customer_id,currency,issued_at,service_start,service_end,total_cents,remaining_cents,recurring_cents,classification,status,reference) VALUES($1,'stripe','in_standalone','cus_standalone','usd','2026-09-01T12:00:00Z','2026-09-01','2026-10-01',50000,0,50000,'recurring','paid','Later invoice allocation')",
    [invoice],
  );
  for (const e of [
    {
      externalId: "ip_standalone",
      kind: "payment" as const,
      amount: 50000,
      occurredAt: new Date(at * 1000).toISOString(),
      sourceReference: "ch_standalone",
    },
    {
      externalId: "re_standalone:ip_standalone",
      kind: "refund" as const,
      amount: 10000,
      occurredAt: new Date((at + 86400) * 1000).toISOString(),
      sourceReference: "re_standalone",
    },
  ])
    await ledger.putEntry(db, {
      ...e,
      invoiceId: invoice,
      provider: "stripe",
      status: "confirmed",
      paymentReference: "ch_standalone",
    });
  allocated = true;
  await syncStandaloneStripeReceipts(source, ["cus_standalone"]);
  const linked = await reports.revenueReport("2026-09", owner);
  assert.equal(linked.totals.collected, receipt.totals.collected);
  assert.equal(linked.totals.net, receipt.totals.net);
  assert.equal(linked.totals.payments, receipt.totals.payments);
  assert.equal(linked.reconciliation.receiptReviewCount, 0);
});

test("Command Center preserves signed identity, self scope, private owner access and replay protection", async () => {
  const secret = "fixture-only-command-bridge-key-123456789";
  const ownerOperator = randomUUID(),
    salesOperator = randomUUID(),
    adminOperator = randomUUID();
  process.env.LINKD_ACCOUNT_PERFORMANCE_SECRET = secret;
  process.env.FINANCE_OWNER_PLATFORM_OPERATOR_ID = ownerOperator;
  process.env.LINKD_ACCOUNT_PERFORMANCE_USERS = JSON.stringify({
    [ownerOperator]: owner.id,
    [salesOperator]: sales.id,
    [adminOperator]: admin.id,
  });
  const url =
    "http://localhost:3017/api/integrations/command-account-performance";
  const send = (
    operatorId: string,
    path: string,
    options: {
      nonce?: string;
      at?: string;
      tamper?: boolean;
      canManage?: boolean;
      body?: unknown;
    } = {},
  ) => {
    const body = JSON.stringify({
      nonce: options.nonce || randomUUID(),
      method: options.body === undefined ? "GET" : "POST",
      path,
      query: path === "revenue/report" ? "?month=2026" : "",
      body: options.body,
      actor: {
        operatorId,
        displayName: "Fixture operator",
        canManage: options.canManage ?? false,
      },
    });
    const at = options.at || String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update(`account-performance/v1:${at}:${body}`)
      .digest("hex");
    return routes.POST(
      new Request(url, {
        method: "POST",
        headers: {
          "x-linkd-report-at": at,
          "x-linkd-report-signature": signature,
        },
        body: options.tamper ? body.replace('"GET"', '"POST"') : body,
      }),
      {
        params: Promise.resolve({
          path: ["integrations", "command-account-performance"],
        }),
      },
    );
  };
  try {
    assert.equal(
      (
        await routes.POST(new Request(url, { method: "POST", body: "{}" }), {
          params: Promise.resolve({
            path: ["integrations", "command-account-performance"],
          }),
        })
      ).status,
      401,
    );
    assert.equal(
      (await send(ownerOperator, "revenue/access", { at: "1000000000" }))
        .status,
      401,
    );
    assert.equal(
      (await send(ownerOperator, "revenue/access", { tamper: true })).status,
      401,
    );
    const nonce = randomUUID();
    assert.equal(
      (await send(ownerOperator, "revenue/access", { nonce })).status,
      200,
    );
    assert.equal(
      (await send(ownerOperator, "revenue/access", { nonce })).status,
      409,
    );
    assert.equal(
      (await send(adminOperator, "owner/plans", { canManage: true })).status,
      404,
    );
    assert.equal((await send(salesOperator, "owner/plans")).status, 404);
    assert.equal(
      (await send(ownerOperator, "owner/plans", { canManage: true })).status,
      200,
    );
    const generic = await send(salesOperator, "revenue/report");
    assert.equal(generic.status, 200);
    assert.doesNotMatch(
      await generic.text(),
      /first_month_bps|residual_bps|bonus_cents|private_compensation/,
    );
    assert.equal(
      (await send(salesOperator, "revenue/account", { body: {} })).status,
      403,
    );
    process.env.ACCOUNT_PERFORMANCE_LOCATION = "command-centre";
    assert.equal((await request("revenue/access", owner)).status, 404);
    assert.equal((await request("owner/plans", owner)).status, 404);
    assert.equal((await send(ownerOperator, "revenue/workspace")).status, 200);
  } finally {
    for (const key of [
      "LINKD_ACCOUNT_PERFORMANCE_SECRET",
      "FINANCE_OWNER_PLATFORM_OPERATOR_ID",
      "LINKD_ACCOUNT_PERFORMANCE_USERS",
      "ACCOUNT_PERFORMANCE_LOCATION",
    ])
      delete process.env[key];
  }
});

test("assigns both managers to active accounts once, preserving shared sellers and excluding ended service", async () => {
  const { assignActiveManagers } =
    await import("../src/server/account-managers");
  const id = randomUUID(),
    expired = randomUUID(),
    paused = randomUUID(),
    other = randomUUID();
  const input = { primary: sales.id, secondary: admin.id };
  const auditBefore = (
    await db.query(
      "SELECT count(*) FROM revenue_audit WHERE action='account-managers'",
    )
  ).rows[0].count;

  await db.query(
    "INSERT INTO companies(id,name,owner_id,lifecycle) VALUES ($1,'Joint',$4,'active'),($2,'Ended',$4,'active'),($3,'Paused',$4,'paused'),($5,'Churned',$4,'churned')",
    [id, expired, paused, owner.id, other],
  );
  await db.query(
    `INSERT INTO revenue_accounts(company_id,seller_id,shared_seller_ids,active_from,active_until,evidence)
      VALUES ($1,$2,ARRAY[$3::uuid],'2020-01-01',NULL,'retain'),($4,$2,'{}','2020-01-01','2020-01-31','ended')`,
    [id, owner.id, admin.id, expired],
  );
  const preview = await assignActiveManagers(admin, input, false);
  assert.ok(preview.changes);
  assert.equal(
    preview.changes.some((a) => a.name === "Joint"),
    true,
  );
  assert.equal(
    preview.changes.some((a) =>
      ["Ended", "Paused", "Churned"].includes(a.name),
    ),
    false,
  );
  const confirmed = { ...input, fingerprint: preview.fingerprint };
  const result = await assignActiveManagers(admin, confirmed, true);
  assert.ok("applied" in result && result.applied === preview.changes.length);
  const report = await reports.revenueReport(
    reportingMonth(),
    admin,
    [admin.id, sales.id],
    "managed",
  );
  const matches = report.rows.filter((r) => r.companyId === id);
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].sellerIds, [owner.id, admin.id]);
  assert.equal(matches[0].managerId, sales.id);
  assert.equal(matches[0].coManagerId, admin.id);
  assert.equal(
    (
      await reports.revenueReport(reportingMonth(), admin, admin.id, "managed")
    ).rows.some((r) => r.companyId === id),
    true,
  );
  assert.equal(
    (
      await db.query(
        "SELECT evidence FROM revenue_accounts WHERE company_id=$1",
        [id],
      )
    ).rows[0].evidence,
    "retain",
  );
  await assert.rejects(assignActiveManagers(admin, confirmed, true), /changed/);
  assert.equal(
    Number(
      (
        await db.query(
          "SELECT count(*) FROM revenue_audit WHERE action='account-managers'",
        )
      ).rows[0].count,
    ) - Number(auditBefore),
    result.applied,
  );
});

test("sales accounts cannot apply shared manager changes", async () => {
  const response = await request("revenue/manager-apply", sales, {
    primary: sales.id,
    secondary: admin.id,
  });
  assert.equal(response.status, 403);
});

test("a stale profile cannot replace a shared primary manager", async () => {
  const id = randomUUID();
  await db.query(
    "INSERT INTO companies(id,name,owner_id,lifecycle) VALUES ($1,'Stale profile',$2,'active')",
    [id, owner.id],
  );
  await db.query(
    "INSERT INTO revenue_accounts(company_id,manager_id,co_manager_id,evidence) VALUES ($1,$2,$3,'retain')",
    [id, sales.id, admin.id],
  );
  const edit = {
    companyId: id,
    sellerId: owner.id,
    managerId: owner.id,
    soldOn: null,
    firstServiceOn: null,
    activeFrom: null,
    activeUntil: null,
    verified: false,
    evidence: "updated",
  };
  assert.equal((await request("revenue/account", admin, edit)).status, 409);
  assert.deepEqual(
    (
      await db.query(
        "SELECT manager_id,co_manager_id,evidence FROM revenue_accounts WHERE company_id=$1",
        [id],
      )
    ).rows[0],
    { manager_id: sales.id, co_manager_id: admin.id, evidence: "retain" },
  );
  assert.equal(
    (
      await request("revenue/account", admin, {
        ...edit,
        expectedManagerId: sales.id,
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (
      await db.query(
        "SELECT manager_id,co_manager_id,evidence FROM revenue_accounts WHERE company_id=$1",
        [id],
      )
    ).rows[0],
    { manager_id: owner.id, co_manager_id: admin.id, evidence: "updated" },
  );
});
