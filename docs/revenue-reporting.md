# Account performance and payment history

The Account performance workspace provides neutral reports for accounts sold or managed, payment counts, credits, unpaid invoices, and recurring cash growth. It supports month and full-year views, a monthly payment/growth table, multiple team members or All, and the 2026 history cohort. Shared historical sellers appear in each individual report; a combined selection deduplicates accounts and payments. Moving a new opportunity to Won captures its individual seller automatically and preserves that seller through later ownership changes. Service activation remains separately verified. The existing Reports page still shows contract MRR; that metric is not cash collected.

Sales users see accounts they sold or currently manage, enforced by the report API. Onboarding and admin users can compare all accounts or filter one or several team members. Billing record edits, source matching, imports and sync requests require admin access. Original salesperson, current manager, sale date and service dates are separate, evidence-backed fields. CRM ownership alone does not establish who originally sold an account.

## Payment rules

- Report months use America/Chicago. Successful captured Stripe charges backed by a balance transaction count on their collection date. Pending and failed payments, an invoice's `paid` flag, external payment records, and credit-only settlement do not establish new cash received.
- Stripe credit notes and manual customer-balance adjustments are shown separately. A voided credit has a dated reversal. Credits are not deducted again from the already-reduced cash receipt. Successful refunds, disputes and recoveries affect cash on their own dates; processor fees are not customer refunds.
- Recurring cash excludes tax and amounts classified as setup/other. Mixed invoices, prorations, unsupported external-payment evidence and uncertain service periods require review. Invoice classification is preserved on subsequent syncs after an administrator documents a review.
- RJO invoices identify each customer and service period. Record the check, allocate it across those invoices, then record deposit and clearing dates. Only cleared, allocated amounts count. A returned check reverses previously counted cash on the return date; one returned before clearing creates no cash. Unallocated amounts and uncleared checks stay visible for reconciliation. A remittance statement is stored separately until its actual check is identified. Statements alone create no cash. RJO checks can allocate to Stripe invoices for an explicitly RJO-linked account, so a Stripe-issued RJO bill is not duplicated; its Stripe credits and balance remain authoritative. The application has no manual credit path; credits come from Stripe.
- Payment count counts each distinct charge/check once for the report. One check allocated to several accounts appears on each account; the report total is deduplicated.
- Unpaid means the current remaining balance on invoices issued in the selected period, not a reconstructed historical aging balance. Annual receipts and catch-up payments can affect recurring cash growth; earlier service periods collected this month are disclosed in the collapsed reconciliation details.
- Current months, incomplete syncs, unmatched/unclassified invoices, unverified account history, unallocated checks and pending remittances/clearing display a small Provisional badge. A successful import or sync is not, by itself, an accounting reconciliation.

## Runtime setup

Apply migrations 011–016 with the normal migration job before starting the updated web and worker images. Add server-side settings from `.env.example`; never expose provider keys as `NEXT_PUBLIC_` values or put them in customer history files.

Use a restricted Stripe read key for the intended billing account. The reader needs access to the account identity, invoices and line items, invoice payments, payment intents, charges, credit notes, refunds, disputes, balance transactions, customers and customer-balance transactions. The SDK is pinned to API `2026-11-18.endive`. Set `REVENUE_STRIPE_ACCOUNT_ID` to the expected `acct_` ID and choose live/test mode explicitly. A mismatched account, environment, currency or incomplete pagination fails the sync. Existing history cannot silently switch Stripe accounts. Only USD is currently supported.

The initial backfill reads all invoices and their associated payments, credit notes, refunds and disputes **only for linked Stripe customer IDs**, including pre-2026 invoices collected or adjusted during 2026. Link customers before syncing; no links fails closed. This prevents other businesses sharing the same Stripe account from entering this ledger. It also reads manual balance adjustments for all linked customers. Standalone captured charges are imported as receipts, including setup and catch-up payments with no invoice. They count as cash, with refunds/disputes on their own dates, but remain outside recurring cash until an administrator verifies the service period and recurring portion. If later allocated to an invoice, the receipt is reduced or retired so the same payment is never counted twice. Customer credit balances alone do not establish cash received. Source IDs make replays safe. Each invoice commits atomically; a partial run remains provisional and can be retried.

Run the first history sync in an operational job:

```sh
npm run revenue:sync
```

For the runtime image, use `node --import tsx scripts/revenue-sync.ts` with injected environment variables (no `.env` file is shipped). A full scan can take time, so schedule large initial backfills separately from the communications worker. The admin page can queue later scans on the worker. `REVENUE_STRIPE_AUTO_SYNC=true` enables a daily scan; it is off by default. The reader refuses more than 100,000 invoices in one run.

Optional signed webhook endpoint: `/api/webhooks/revenue-stripe`. Configure `REVENUE_STRIPE_WEBHOOK_SECRET` for that destination. Invoice, invoice-payment, credit-note, charge, refund and customer-update events queue a coalesced sync; duplicates do not create duplicate jobs. The endpoint rejects invalid signatures, Connect-account events and a mode mismatch. A daily scan remains useful for missed events. No customer charge, refund or credit is created by this integration.

### Production refresh

Production uses the dedicated Cloud Run job `sales-revenue-stripe-sync` in
`linkd-v2-500003` / `us-central1`. Cloud Scheduler job
`sales-revenue-stripe-daily` invokes it at 03:15 America/Chicago each day. The
web and communications worker keep `REVENUE_STRIPE_AUTO_SYNC=false`; a full
history scan runs separately from communications work. The signed Stripe
webhook is optional and is not required for this scheduled refresh.

The job uses the same immutable image as the web and worker, the dedicated
Sales Force runtime service account, the existing private database connection,
and Secret Manager references for the database and Stripe reader. Its timeout
is two hours, with one retry. The database advisory lock prevents overlapping
scans, and source identifiers make retries safe. Keep these settings and update
the job image alongside future web/worker releases.

To request a refresh through the configured scheduler:

```sh
gcloud scheduler jobs run sales-revenue-stripe-daily \
  --project=linkd-v2-500003 --location=us-central1
```

Check the resulting Cloud Run execution and Billing records' last-sync status.
A successful scheduler HTTP request only starts the job; it does not establish
that the Stripe scan completed. Failed or interrupted scans retain committed
source records and leave reports provisional until a successful retry.

## Historical import

1. Match Stripe customer IDs and stable RJO customer references to existing Sales Force company UUIDs. Names are not used to silently guess a match.
2. Verify original sellers, original sale dates, first service dates and active dates against historical source records. If a detail is unknown, leave it unverified; do not assume every account belongs to one salesperson. Explicit owner-approved shared history uses `sharedSellerIds`. A `history_cohort` groups imported accounts separately from original sale dates; source-system migration dates must not be passed off as original sales.
3. Import RJO statements, check remittances, bank clearing/return dates and allocations. Stripe financial history comes from its sync.
4. Reconcile both 2026 and December 2025 if January growth must be compared with the prior month. The report picker defaults to 2026 onward, and January's comparison includes December 2025.

The Billing records page accepts this JSON structure. UUIDs below are placeholders to replace with existing CRM records; amounts are integer cents and service ends are exclusive. All arrays are optional. The preview performs all validations inside a rolled-back transaction. Apply requires the fingerprint of that exact file; applying it again is a no-op. Files must be under 3.5 MB; split larger datasets with stable IDs. Import dependency order is accounts, links, invoices, checks, allocations, then returns.

```json
{
  "accounts": [
    {
      "companyId": "00000000-0000-4000-8000-000000000001",
      "sellerId": "00000000-0000-4000-8000-000000000002",
      "managerId": "00000000-0000-4000-8000-000000000003",
      "soldOn": "2026-01-10",
      "firstServiceOn": "2026-02-01",
      "activeFrom": "2026-02-01",
      "activeUntil": null,
      "verified": true,
      "evidence": "Signed agreement and service activation record"
    }
  ],
  "links": [
    {
      "provider": "rjo",
      "externalId": "rjo-customer-reference",
      "companyId": "00000000-0000-4000-8000-000000000001"
    }
  ],
  "invoices": [
    {
      "externalId": "RJO-2026-02-customer-reference",
      "customerId": "rjo-customer-reference",
      "issuedOn": "2026-02-01",
      "serviceStart": "2026-02-01",
      "serviceEnd": "2026-03-01",
      "totalCents": 50000,
      "recurringCents": 50000,
      "reference": "February RJO statement, line 12"
    }
  ],
  "checks": [
    {
      "checkNumber": "12345",
      "amountCents": 50000,
      "receivedOn": "2026-02-10",
      "depositedOn": "2026-02-11",
      "clearedOn": "2026-02-13",
      "returnedOn": null,
      "reference": "RJO remittance and bank clearing record"
    }
  ],
  "allocations": [
    {
      "checkNumber": "12345",
      "invoiceReference": "RJO-2026-02-customer-reference",
      "amountCents": 50000
    }
  ]
}
```

Billing management shows the newest 500 invoices/checks matching its search. Search by account/customer ID, invoice reference, check number or remittance reference to work on older records. Report totals use all stored records. Wrong immutable check details or billing links require an audited administrative correction rather than an overwrite through this UI. Accounts with cancellation/reactivation gaps or billing spanning several service months need additional allocation review; one continuous active range is currently stored per account.

## Owner-only workspace

The production UI belongs to Linkd Admin's Command Center under
`/command-centre/account-performance`. The existing ledger and Stripe refresh
remain the financial source. The Admin BFF calls the POS authority, which verifies
the employee's active platform identity and permissions before signing the exact
operation for `/api/integrations/command-account-performance`. The bridge accepts
only reporting and owner-record operations, expires signatures after one minute,
and rejects reused nonces. No browser receives the shared signing key.

Configure the same `LINKD_ACCOUNT_PERFORMANCE_SECRET` on the POS API and this
service. `LINKD_ACCOUNT_PERFORMANCE_USERS` maps verified platform operator UUIDs
to the ledger's existing team UUIDs. The private owner must match both
`FINANCE_OWNER_PLATFORM_OPERATOR_ID` and `FINANCE_OWNER_USER_ID`, and retain active
platform access. Configure the same exact operator UUID on the POS API, where it
grants management within this report without changing platform-wide permissions.
Other active platform members can use generic reports;
unmapped members have no billing-management access. Setting
`ACCOUNT_PERFORMANCE_LOCATION=command-centre` removes the Salesforce navigation
entry and rejects its old report APIs and owner page. It does not delete history.

`/owner/compensation` and `/api/owner/*` require the exact existing administrator UUID in `FINANCE_OWNER_USER_ID`. Other admins are denied as well. Unset configuration disables private access. Rates, bonus amounts, calculations, finalized statements, adjustments and recorded payouts are never returned by the shared workspace, payment report or billing-management APIs. Do not put employee-specific compensation in CRM notes or import evidence.

The owner configures private, effective-dated plans. Sales calculations distinguish the first service month from subsequent months; a delayed first payment retains its original service-month treatment. Refunds reverse the rate associated with the original service period. Annual/multi-period receipts remain held until a supported monthly source allocation is available; automatic amortization is not implemented. Do not shorten an annual invoice’s service period to bypass this check. Operations plans award a fixed configured amount only when company-wide net recurring cash increases over the previous month. Missing bonus amounts stay unset and block finalization.

Closed statements store an immutable snapshot taken from a consistent database view. Plan edits and adjustments serialize with finalization for that person. A source change after finalization shows the difference without rewriting the statement; post a documented correction to an open month. Finalization requires completed months, a successful Stripe sync, resolved source exceptions and a reconciliation note. Payments are records of payments already made, bounded to the finalized balance; this feature does not issue payroll or transfer funds. Negative totals remain visible and are not silently paid or carried forward.

Production data and runtime credentials are supplied through authenticated operational imports and Secret Manager, never committed fixtures. A shared provider customer linked to several source companies must be mapped once, with other company records retained for review; it must not multiply receipts. Missing original-sale evidence and bank clearing remain explicit reconciliation work.

## Validation

`npm run typecheck`, `npm test`, `npm run build`, and `npm run format:check` are the standard checks. Revenue tests cover Central-time boundaries, delayed first payments, reversals, partial/returned/uncleared RJO checks, duplicate and atomic imports, Stripe evidence, linked-customer scope and replay, standalone receipts and later invoice allocation, full-year totals, shared-team deduplication, RJO allocations to Stripe invoices and pending remittances, signature deduplication, private endpoint denial for other admins, fixed growth bonuses, concurrent finalization and frozen statements. Fixtures never contact a payment provider.
