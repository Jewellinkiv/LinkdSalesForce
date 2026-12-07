import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commandLeadPayload,
  excludedCommandLead,
} from "../src/server/command-leads";

test("website intake carries attribution, owner, and original answers without inventing consent", () => {
  const row = {
    id: "fixture",
    version: 2,
    kind: "form",
    brand: "linkd",
    title: "Demo request",
    name: "Taylor Example",
    email: "person@example.test",
    owner_email: "sales@example.test",
    company_name: "Example Store",
    created_at: "2026-12-07T12:00:00Z",
    details: {
      message: "Please call",
      fields: { locations: "2" },
      tracking: { utm_source: "email" },
    },
  };
  const payload = commandLeadPayload(row);
  assert.equal(payload.source, "website");
  assert.equal(payload.ownerEmail, "sales@example.test");
  assert.match(payload.notes, /locations: 2/);
  assert.match(payload.notes, /utm_source/);
  assert.equal(payload.emailSuppressed, false);
  assert.equal("emailConsent" in payload, false);
});
test("booking cancellations do not create a new scheduled demo", () => {
  const payload = commandLeadPayload({
    id: "booking",
    version: 3,
    kind: "booking",
    status: "canceled",
    brand: "linkd",
    title: "Demo",
    created_at: "2026-12-07T12:00:00Z",
    starts_at: "2026-12-08T12:00:00Z",
    details: { cancellation: { reason: "Rescheduling" } },
  });
  assert.equal(payload.event, "canceled");
  assert.equal(payload.followUp, "");
  assert.equal(payload.stage, "Prospecting");
  assert.match(payload.notes, /Rescheduling/);
});
test("archived QA and an explicit internal test stay out of Command Center", () => {
  assert.equal(excludedCommandLead({ review_status: "archived" }), true);
  assert.equal(
    excludedCommandLead({ company_name: "test", email: "staff@jewellink.com" }),
    true,
  );
  assert.equal(
    excludedCommandLead({
      company_name: "Contest Jewelers",
      email: "person@contest-jewelers.com",
    }),
    false,
  );
});
