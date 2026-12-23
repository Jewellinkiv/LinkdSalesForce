import test from "node:test";
import assert from "node:assert/strict";
import { deliver, payload, endpoint } from "../scripts/jewellink/directory";

const row = {
  id: "test-account",
  companyId: "company",
  company: "JewelLink",
  contact: "William Jones",
  email: "william@jewellink.com",
  created: new Date("2026-12-23T12:00:00Z"),
  verified: true,
};
test("account intake is a directory contact with stable identity and no mailing instructions", () => {
  const item = payload(row)!;
  assert.equal(item.stage, "Directory");
  assert.equal(item.event, "history");
  assert.equal(item.company, "");
  assert.equal(
    item.externalId,
    payload({ ...row, verified: false })?.externalId,
  );
  assert.match(item.notes, /JewelLink/);
  assert.equal("subscribed" in item, false);
});
test("demo company is not a user source", () =>
  assert.equal(payload({ ...row, company: "Demo Store" }), null));
test("an ambiguous match is held without choosing a different store", async () => {
  const result = await deliver(
    payload(row)!,
    "x".repeat(32),
    async (url, init) => {
      assert.equal(url, endpoint);
      assert.equal(init?.redirect, "error");
      assert.equal(JSON.parse(String(init?.body)).email, row.email);
      return new Response(null, { status: 409 });
    },
  );
  assert.equal(result, "review");
});
