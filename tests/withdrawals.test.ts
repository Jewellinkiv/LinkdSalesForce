import test from "node:test";
import assert from "node:assert/strict";
import { withdrawals } from "../scripts/withdrawals/reader";
test("Read only negative statuses, preserving the strongest denial across overlapping pages", async () => {
  const requests: string[] = [];
  const { blocks, malformed } = await withdrawals(
    "test-us21",
    "abc",
    new Date(0),
    async (input, init) => {
      const url = new URL(String(input));
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.ok(url.searchParams.has("since_last_changed"));
      const kind = url.searchParams.get("status"),
        i = Number(url.searchParams.get("offset"));
      requests.push(kind + "-" + i);
      return Response.json({
        total_items: kind === "cleaned" ? 1 : 2,
        members: [
          {
            status: kind,
            id: kind + "-" + i,
            email_address: i ? "malformed" : " William@Jewellink.com ",
          },
        ],
      });
    },
  );
  assert.deepEqual(requests, ["unsubscribed-0", "unsubscribed-1", "cleaned-0"]);
  assert.deepEqual(blocks, [
    { address: "william@jewellink.com", reason: "unsubscribed" },
  ]);
  assert.equal(malformed, 1);
});
test("Reject an unexpected subscribed response before persisting any records", async () => {
  await assert.rejects(
    withdrawals("test-us21", "abc", null, async () =>
      Response.json({
        total_items: 1,
        members: [
          {
            status: "subscribed",
            id: "1",
            email_address: "william@jewellink.com",
          },
        ],
      }),
    ),
  );
});
test("Fail closed when a page repeats", async () => {
  await assert.rejects(
    withdrawals("test-us21", "abc", null, async () =>
      Response.json({
        total_items: 2,
        members: [
          {
            status: "unsubscribed",
            id: "1",
            email_address: "william@jewellink.com",
          },
        ],
      }),
    ),
    /Inconsistent/,
  );
});
