import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "./db";
import { HttpError } from "./auth";
import { boundedText } from "./webhooks";
import { revenueRoute } from "./revenue-api";
import { compensationRoute } from "./compensation";
import type { User } from "../lib/types";

const envelope = z
  .object({
    nonce: z.uuid(),
    method: z.enum(["GET", "POST"]),
    path: z.string().regex(/^(revenue|owner)\/[a-z-]+$/),
    query: z.string().max(4000),
    body: z.unknown().optional(),
    actor: z
      .object({
        operatorId: z.uuid(),
        displayName: z.string().min(1).max(150),
        canManage: z.boolean(),
      })
      .strict(),
  })
  .strict();

// The POS authority verifies the active employee identity and permissions on
// every request. The signature binds that actor to the complete operation.
export async function commandRevenue(request: Request) {
  const secret = process.env.LINKD_ACCOUNT_PERFORMANCE_SECRET;
  if (!secret || secret.length < 32)
    throw new HttpError(503, "Connection unavailable.");
  const at = request.headers.get("x-linkd-report-at") || "";
  const signature = request.headers.get("x-linkd-report-signature") || "";
  if (
    !/^\d{10}$/.test(at) ||
    Math.abs(Date.now() / 1000 - Number(at)) > 60 ||
    !/^[a-f0-9]{64}$/.test(signature)
  )
    throw new HttpError(401, "Invalid report authorization.");
  const raw = await boundedText(request, 4000000);
  const expected = createHmac("sha256", secret)
    .update(`account-performance/v1:${at}:${raw}`)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
    throw new HttpError(401, "Invalid report authorization.");
  const input = envelope.parse(JSON.parse(raw));
  const mapping = z
    .record(z.uuid(), z.uuid())
    .parse(JSON.parse(process.env.LINKD_ACCOUNT_PERFORMANCE_USERS || "{}"));
  const mappedId = mapping[input.actor.operatorId];
  const mapped = mappedId
    ? (
        await db.query<User>(
          "SELECT id,name,email,role FROM users WHERE id=$1 AND active=true",
          [mappedId],
        )
      ).rows[0]
    : undefined;
  if (mappedId && !mapped)
    throw new HttpError(403, "Account access unavailable.");
  const owner =
    input.actor.operatorId === process.env.FINANCE_OWNER_PLATFORM_OPERATOR_ID &&
    mapped?.id === process.env.FINANCE_OWNER_USER_ID &&
    input.actor.canManage;
  if (
    mapped?.id === process.env.FINANCE_OWNER_USER_ID &&
    input.actor.operatorId !== process.env.FINANCE_OWNER_PLATFORM_OPERATOR_ID
  )
    throw new HttpError(403, "Account access unavailable.");
  const user: User = {
    id: mapped?.id || input.actor.operatorId,
    name: mapped?.name || input.actor.displayName,
    email: mapped?.email || "",
    role:
      owner || (mapped && input.actor.canManage)
        ? "admin"
        : mapped?.role === "sales"
          ? "sales"
          : "onboarding",
  };
  if (input.path.startsWith("owner/") && !owner)
    throw new HttpError(404, "Route not found.");
  // A captured signed request cannot be replayed, including a billing mutation.
  const accepted = await db.query(
    "INSERT INTO webhook_events(provider,event_key) VALUES('linkd-account-performance',$1) ON CONFLICT DO NOTHING RETURNING event_key",
    [input.nonce],
  );
  if (!accepted.rowCount)
    throw new HttpError(409, "Request already used. Retry with a new request.");
  if (input.path === "revenue/workspace" && input.method === "GET")
    return Response.json(
      {
        user: { id: user.id, name: user.name, role: user.role },
        users: (
          await db.query(
            "SELECT id,name,role FROM users WHERE active=true ORDER BY name",
          )
        ).rows,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  const url = new URL(`/api/${input.path}`, "http://internal");
  url.search = input.query;
  const forwarded = new Request(url, { method: input.method });
  const response =
    (await revenueRoute(input.path, forwarded, input.body || {}, user)) ||
    (await compensationRoute(input.path, forwarded, input.body || {}, user));
  if (!response) throw new HttpError(404, "Route not found.");
  return response;
}
