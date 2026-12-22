import { createHash } from "node:crypto";
import { z } from "zod";
import { transaction } from "./db";
import { HttpError, requireRole } from "./auth";
import type { User } from "../lib/types";

const assignment = z
  .object({
    primary: z.uuid(),
    secondary: z.uuid(),
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
type Account = {
  id: string;
  name: string;
  primary: string | null;
  secondary: string | null;
  revision: string | null;
  previous: string | null;
};

// Preview and apply run the same server-side selection. A client can never
// supply extra company IDs, backdate a change or update a sale or invoice.
export async function assignActiveManagers(
  user: User,
  body: unknown,
  apply: boolean,
) {
  requireRole(user, ["admin"]);
  const { primary, secondary, fingerprint: expected } = assignment.parse(body);
  if (primary === secondary || (apply && !expected))
    throw new HttpError(
      400,
      "Choose two different managers and review the assignment.",
    );
  return transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    const team = (
      await tx.query(
        "SELECT id,name FROM users WHERE active AND id=ANY($1::uuid[]) ORDER BY id FOR SHARE",
        [[primary, secondary]],
      )
    ).rows;
    if (team.length !== 2)
      throw new HttpError(409, "Both managers must be active.");
    const accounts = (
      await tx.query<Account>(`
      SELECT c.id,c.name,coalesce(a.manager_id,c.owner_id) AS "primary",a.co_manager_id AS secondary,
        a.updated_at::text AS revision,a.manager_id AS previous
      FROM companies c LEFT JOIN revenue_accounts a ON a.company_id=c.id
      WHERE c.lifecycle NOT IN ('paused','churned')
        AND CASE WHEN a.active_from IS NULL THEN c.lifecycle='active'
                 ELSE a.active_from <= (now() AT TIME ZONE 'America/Chicago')::date END
        AND (a.active_until IS NULL OR a.active_until >= (now() AT TIME ZONE 'America/Chicago')::date)
      ORDER BY c.id LIMIT 10001`)
    ).rows;
    if (accounts.length > 10000)
      throw new HttpError(409, "Review the account volume before assigning.");
    const changed = accounts.filter(
      (a) => a.primary !== primary || a.secondary !== secondary,
    );
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([user.id, primary, secondary, team, accounts]))
      .digest("hex");
    if (!apply)
      return {
        fingerprint,
        total: accounts.length,
        changes: changed.map(({ name, primary, secondary }) => ({
          name,
          primary,
          secondary,
        })),
      };
    if (expected !== fingerprint)
      throw new HttpError(409, "The account list changed. Preview it again.");
    if (changed.length) {
      const ids = changed.map((a) => a.id);
      const result = await tx.query(
        `
        INSERT INTO revenue_accounts(company_id,manager_id,co_manager_id)
        SELECT unnest($1::uuid[]),$2,$3
        ON CONFLICT(company_id) DO UPDATE SET manager_id=EXCLUDED.manager_id,
          co_manager_id=EXCLUDED.co_manager_id,updated_at=now()
        RETURNING company_id`,
        [ids, primary, secondary],
      );
      if (result.rowCount !== changed.length)
        throw new HttpError(409, "Assignment changed.");
      await tx.query(
        `INSERT INTO revenue_audit(id,actor_id,action,record_id,detail)
        SELECT gen_random_uuid(),$1,'account-managers',entry->>'id',
          jsonb_build_object('previous',entry,'managerId',$2::uuid,'coManagerId',$3::uuid,'batch',$4::text)
        FROM jsonb_array_elements($5::jsonb) entry`,
        [
          user.id,
          primary,
          secondary,
          fingerprint,
          JSON.stringify(
            changed.map(({ id, previous, secondary, revision }) => ({
              id,
              managerId: previous,
              coManagerId: secondary,
              revision,
            })),
          ),
        ],
      );
    }
    return { applied: changed.length, total: accounts.length };
  });
}
