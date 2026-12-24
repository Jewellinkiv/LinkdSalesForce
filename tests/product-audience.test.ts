import test from "node:test";
import assert from "node:assert/strict";
import { products, type Product } from "../scripts/jewellink/directory";
import { reconcile, type Receipt } from "../scripts/jewellink/audience";

const email = "william@jewellink.com";
const account = (product: Product) => ({
  id: "1",
  companyId: "company",
  company: "JewelLink",
  contact: "William Jones",
  email,
  verified: true,
  created: new Date(0),
  product,
});
const accept = async () => ({ id: "one", duplicate: false });
test("one product has inclusive and exclusive filters", async () => {
  const result = await reconcile(
    [account("Linkd")],
    new Map(),
    new Set(),
    accept,
  );
  assert.deepEqual(result.changes.get(email), [
    "Product · Any",
    "Product · Linkd",
    "Only · Linkd",
  ]);
});
test("shared inbox across products and store assignments, then loss of access", async () => {
  const known = new Map<string, Receipt>();
  const rows = [
    ...products.map(account),
    {
      ...account("Linkd"),
      id: "2",
      email: " " + email.toUpperCase() + " ",
      contact: "william jones",
    },
  ];
  const result = await reconcile(rows, known, new Set(), accept);
  assert.equal(result.accepted, 4);
  assert.equal(result.changes.size, 1);
  assert.deepEqual(result.changes.get(email), [
    "Product · Any",
    ...products.map((p) => "Product · " + p),
    "Product · Multiple",
  ]);
  const next = await reconcile(rows.slice(0, 2), known, new Set(), async () =>
    assert.fail("duplicate"),
  );
  assert.equal(
    next.changes.get(email)?.includes("Product · CountRetail"),
    false,
  );
  assert.equal(next.changes.get(email)?.includes("Product · Linkd"), true);
});
test("different names at one inbox need review before publishing", async () => {
  const r = await reconcile(
    [
      account("JewelHire"),
      { ...account("Linkd"), contact: "Different Person" },
    ],
    new Map(),
    new Set(),
    async () => assert.fail("ambiguous contact"),
  );
  assert.equal(r.review, 1);
  assert.deepEqual(r.changes.get(email), []);
});
test("two different Command Center contacts cannot share one product audience", async () => {
  let id = 0;
  const result = await reconcile(
    [account("CountRetail"), account("JewelLink")],
    new Map(),
    new Set(),
    async () => ({ id: String(++id), duplicate: false }),
  );
  assert.equal(result.review, 1);
  assert.deepEqual(result.changes.get(email), []);
});

import { identity } from "../scripts/jewellink/directory";
import {
  digest,
  personDigest,
  reviewMarker,
  reviewedProfile,
} from "../scripts/jewellink/audience";

function reviewedPair() {
  const a = account("Linkd"),
    b = { ...account("CountRetail"), contact: "JONES WILLIAM" };
  const known = new Map<string, Receipt>();
  const receipt = { person: personDigest(a), record: "one" };
  for (const row of [a, b]) {
    for (const key of [
      identity(row),
      digest(row.product + ":" + email),
      digest("email:" + email),
      reviewMarker(row),
      reviewedProfile(row),
    ])
      known.set(key, receipt);
  }
  return { a, b, known };
}
test("a reviewed name order survives replay and loss of one product", async () => {
  const { a, b, known } = reviewedPair();
  const replay = async () => assert.fail("must not republish");
  const both = await reconcile([b, a], known, new Set(), replay);
  assert.equal(both.review, 0);
  assert.equal(both.changes.get(email)?.includes("Product · Multiple"), true);
  const one = await reconcile([b], known, new Set(), replay);
  assert.equal(one.changes.get(email)?.includes("Only · CountRetail"), true);
});
test("a review never transfers to another company", async () => {
  const { a, b, known } = reviewedPair();
  const held = await reconcile(
    [a, { ...b, companyId: "other" }],
    known,
    new Set(),
    async () => assert.fail(),
  );
  assert.equal(held.review, 1);
  assert.deepEqual(held.changes.get(email), []);
});
test("a review never covers a different spelling or a replacement profile", async () => {
  const { a, b, known } = reviewedPair();
  const held = await reconcile(
    [a, { ...b, contact: "Someone Else" }],
    known,
    new Set(),
    async () => assert.fail(),
  );
  assert.equal(held.review, 1);
  assert.deepEqual(held.changes.get(email), []);
});
