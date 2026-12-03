import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db, transaction } from "./db";
import { HttpError, requireRole } from "./auth";
import { assertOwner, notify } from "./workflow-core";
import { linkdLeadStages } from "../lib/lead-pipeline";
import type { User } from "../lib/types";

const stageSql = "COALESCE(i.details->'pipeline'->>'stage','New lead')";
const dueSql = `CASE WHEN ${stageSql} IN ('Won','Lost') THEN NULL ELSE COALESCE((i.details->'pipeline'->>'followUpAt')::timestamptz,i.created_at+interval '1 day') END`;
export async function leadPipeline(params: URLSearchParams) {
  const input = z
    .object({
      stage: z.union([z.enum(linkdLeadStages), z.literal("")]).default(""),
      owner: z.union([z.uuid(), z.literal("")]).default(""),
      q: z.string().max(200).default(""),
      offset: z.coerce.number().int().min(0).max(100000).default(0),
    })
    .parse(Object.fromEntries(params));
  const where =
    "i.brand='linkd' AND i.kind='form' AND i.review_status<>'archived' AND ($1='' OR i.owner_id::text=$1) AND ($2='' OR concat_ws(' ',i.name,i.email,i.company_name,i.details->'tracking'->>'utm_campaign') ILIKE '%'||$2||'%')";
  const counts = (
    await db.query(
      `SELECT ${stageSql} stage,count(*)::int count FROM inbound_records i WHERE ${where} GROUP BY 1`,
      [input.owner, input.q],
    )
  ).rows;
  const total = counts
    .filter((r) => !input.stage || r.stage === input.stage)
    .reduce((n, r) => n + r.count, 0);
  const records = (
    await db.query(
      `SELECT i.*,u.name owner_name,${stageSql} pipeline_stage,${dueSql} follow_up_at,COALESCE(i.details->'pipeline'->>'nextAction','Contact the store and arrange a next step') next_action FROM inbound_records i JOIN users u ON u.id=i.owner_id WHERE ${where} AND ($3='' OR ${stageSql}=$3) ORDER BY ${dueSql} ASC NULLS LAST,i.created_at DESC,i.id LIMIT 50 OFFSET $4`,
      [input.owner, input.q, input.stage, input.offset],
    )
  ).rows;
  return { records, counts, total };
}

export async function updateLeadPipeline(body: unknown, user: User) {
  requireRole(user, ["admin", "sales"]);
  const input = z
    .object({
      id: z.uuid(),
      version: z.number().int(),
      ownerId: z.uuid(),
      stage: z.enum(linkdLeadStages),
      nextAction: z.string().trim().max(1200),
      followUpAt: z.iso.datetime({ offset: true }).nullable(),
      notes: z.string().trim().max(10000),
    })
    .parse(body);
  const closed = ["Won", "Lost"].includes(input.stage);
  if (!closed && (!input.nextAction || !input.followUpAt))
    throw new HttpError(
      400,
      "Add a next action and follow-up time for an open lead.",
    );
  await transaction(async (tx) => {
    const r = (
      await tx.query(
        "SELECT * FROM inbound_records WHERE id=$1 AND brand='linkd' AND kind='form' AND review_status<>'archived' FOR UPDATE",
        [input.id],
      )
    ).rows[0];
    if (!r) throw new HttpError(404, "Linkd lead not found.");
    if (r.version !== input.version)
      throw new HttpError(409, "This lead changed. Refresh before saving.");
    if (
      user.role !== "admin" &&
      (r.owner_id !== user.id || input.ownerId !== user.id)
    )
      throw new HttpError(
        403,
        "Only an administrator can reassign another person's lead.",
      );
    await assertOwner(tx, input.ownerId);
    const pipeline = {
      stage: input.stage,
      nextAction: closed ? "" : input.nextAction,
      followUpAt: closed ? null : input.followUpAt,
    };
    await tx.query(
      "UPDATE inbound_records SET owner_id=$2,details=jsonb_set(details,'{pipeline}',$3::jsonb),notes=$4,version=version+1,updated_at=now() WHERE id=$1",
      [input.id, input.ownerId, JSON.stringify(pipeline), input.notes],
    );
    await tx.query(
      "INSERT INTO inbound_events(id,record_id,event_key,title,body,actor_id) VALUES($1,$2,$3,$4,$5,$6)",
      [
        randomUUID(),
        r.id,
        `pipeline:${r.id}:${input.version}`,
        `Lead stage: ${input.stage}`,
        closed
          ? input.notes
          : `Next: ${input.nextAction}\nFollow up: ${input.followUpAt}\n${input.notes}`,
        user.id,
      ],
    );
    if (r.owner_id !== input.ownerId)
      await notify(
        tx,
        input.ownerId,
        r.company_id,
        "Linkd lead assigned",
        `${r.company_name} · ${r.name}. Open the Linkd lead pipeline.`,
        `pipeline-assigned:${r.id}:${input.version}`,
      );
  });
}
