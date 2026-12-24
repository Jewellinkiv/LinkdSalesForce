# Product directory intake

The hourly jewellink-user-intake job reads new business users from JewelLink, Linkd, JewelHire and CountRetail. It matches their other active accounts by normalized email. The start time applies to account creation. It does not backfill the entire historical directory. Pending accounts can qualify later. JewelHire requires an active store assignment, Linkd requires a linked login, and CountRetail requires a login identity or login history and active retailer or agency access. Applicants and customer address books are outside this intake.

## Targeting

In Command Center, select one newsletter list and choose its segment before reviewing recipients.

- **Product · Linkd** includes everyone who uses Linkd, including people who also use other products. Each product has its own tag.
- **Only · Linkd** includes people who use Linkd alone. Each product has this option.
- **Product · Multiple** includes users with two or more products.
- **Product · Any** reaches the combined group once per address in a single campaign. Separate campaigns or publications make independent deliveries.

These ten names are reserved for the sync. The job updates tags on subscribed rows in each existing list, leaves other tags alone, and can remove product tags when access ends. It never subscribes an account, changes contact permission, or sends mail. Existing audience restrictions still apply. Tags appear when populated. A Directory entry with product history can exist without a matching subscription.

## Deployment and recovery

Build scripts/jewellink/cloudbuild.yaml with just scripts/jewellink and the package manifests from the checked commit. Pin the resulting image digest. Use one task, zero automatic retries, a private receipt bucket, and Secret Manager references. The job has no web route or mail credentials. It is independent of registers, user registration and payment services.

JEWELLINK_SOURCE uses the existing production account reader. JEWELHIRE_SOURCE and COUNTRETAIL_SOURCE use dedicated column-limited SELECT roles. LINKD_SOURCE has explicit SET access to linkd_platform_read and linkd_newsletter_intake. DIRECTORY_SCOPE is the approved marketing operator's provider, tenantId, subject and operator id for row-level directory authorization. Revoked directory access fails the run. COMMAND_LEAD_INTAKE_SECRET signs contact history requests. Keep credentials and scope out of logs.

Initialize suite.json once in RECEIPT_BUCKET from the original receipts.json with start and received preserved. Add suite as the second UTC cutover and bindings as an empty object. Pin START_AT and SUITE_START_AT to these timestamps. Keep the original file for rollback. Generation checks prevent lost updates. The new ledger holds digests and Command Center IDs. Source IDs remain stable across retries. MODE=pilot requires PILOT_ADDRESS and all four active accounts for that address. MODE=live requires the pilot setting to be absent.

Check the job summary for accepted, duplicate, deferred and review counts. Conflicting names, changed account identities, different matched records and HTTP 409s are held. Resolve the identity in the source and Command Center before retrying. Review logs contain only opaque source identifiers. Deferred deliveries resume next run. Pause the job schedule during recovery. Restore the prior approved image with its prior settings and receipt object for JewelLink-only operation. Existing tags remain until reconciled, so hold product sends during recovery. No database schema migration is required.

## Resolving directory conflicts

When independent evidence identifies one person, the operator can bind the reviewed accounts to the same existing record or to one newly imported contact. Keep all original names in the source systems. For differing spellings, store both reviewMarker and reviewedProfile entries in the private receipt map for each reviewed account, with the same canonical person digest and record ID as the email, product and source bindings. Save these in one generation-checked write. A marker alone never authorizes a match. The exact profile, company ID, email, account ID and record must still agree at the next run. A changed identity returns to review. Removing the review entries restores ordinary strict matching. Never infer a subscription from a review.
