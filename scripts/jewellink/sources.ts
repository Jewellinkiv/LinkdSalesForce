import {
  database,
  products,
  payload,
  type Product,
  type Account,
} from "./directory";
import { z } from "zod";
import type { Client } from "pg";
export const access = z.object({
  provider: z.string().min(1),
  tenantId: z.string().min(1),
  subject: z.string().min(1),
  id: z.string().uuid(),
});
export type Scope = z.infer<typeof access>;
export type Connections = Record<Product, string>;
const query: Record<Product, string> = {
  JewelLink: `
     SELECT u.id, u."createdAt" AT TIME ZONE 'UTC' AS created, u."companyId",
       coalesce(nullif(trim(c.name),''),c."companyName",'') AS company,
       coalesce(nullif(trim(u."fullName"),''),concat_ws(' ',u."firstName",u."lastName")) AS contact,
       lower(trim(u.email)) AS email,u."emailVerified" IS NOT NULL AS verified
     FROM public."user" u JOIN public.franchize c ON c.id=u."companyId"
     WHERE u."isActive" AND c."isActive" AND NOT c."isDemo" AND NOT c."demoSampleData"
       AND NOT u."isExternalAcademyLearner" AND length(trim(u.email))>0
`,
  Linkd: `SELECT u.organization_id::text||':'||u.id::text AS id,u.created_at AS created,
o.id::text AS "companyId",o.name AS company,u.display_name AS contact,
lower(trim(u.email)) AS email,false AS verified
FROM public.staff_users u JOIN public.organizations o ON o.id=u.organization_id
WHERE u.status='active' AND u.archived_at IS NULL AND u.identity_provider IS NOT NULL
 AND o.status='active' AND o.slug !~* '(^|[-_])(demo|test|sandbox|practice|qa)([-_]|$)'`,
  JewelHire: `SELECT u.id,u.created_at AS created,c.id AS "companyId",c.name AS company,
u.name AS contact,lower(trim(u.email)) AS email,false AS verified
FROM public.users u JOIN public.companies c ON c.id=u.company_id
WHERE c.status='active' AND u.status='active' AND NOT u.platform_admin
 AND (u.native_auth_enabled OR u.jewellink_user_id IS NOT NULL)
 AND EXISTS(SELECT FROM public.store_users m JOIN public.stores s ON s.id=m.store_id
 WHERE m.user_id=u.id AND m.status='active' AND s.company_id=c.id AND s.status='active')`,
  CountRetail: `SELECT u.id::text,u.created_at AS created,
coalesce(r.id::text,a.id::text,'agency') AS "companyId",
coalesce(r.name,a.name,'CountRetail agency') AS company,
concat_ws(' ',u.first_name,u.last_name) AS contact,lower(trim(u.email)) AS email,false AS verified
FROM public.users u JOIN public.memberships m ON m.user_id=u.id
LEFT JOIN public.retailers r ON r.id=m.retailer_id
LEFT JOIN public.agencies a ON a.id=m.agency_id
WHERE u.is_active AND u.deleted_at IS NULL AND m.is_active AND m.deleted_at IS NULL
AND (nullif(trim(u.firebase_uid),'') IS NOT NULL OR u.last_login_at IS NOT NULL)
AND m.role<>'super_admin' AND (
 (r.is_active AND r.deleted_at IS NULL AND NOT r.is_internal_data_container) OR
 (m.retailer_id IS NULL AND m.role IN ('agency_owner','agency_user') AND
 ((a.id IS NOT NULL AND a.deleted_at IS NULL) OR (m.agency_id IS NULL AND m.role='agency_owner'))))`,
};
async function directoryScope(db: Client, scope: Scope) {
  await db.query("SET LOCAL ROLE linkd_platform_read");
  await db.query(
    `SELECT set_config('app.identity_provider',$1,true),set_config('app.identity_tenant_id',$2,true),
 set_config('app.identity_subject',$3,true),set_config('app.platform_operator_id',$4,true)`,
    [scope.provider, scope.tenantId, scope.subject, scope.id],
  );
  if (!(await db.query("SELECT 1 FROM public.organizations LIMIT 1")).rowCount)
    throw Error("Directory unavailable");
}
// A date selects new accounts. An explicit address list selects the other
// memberships of those people, including ones created before cutover.
export async function readProduct(
  product: Product,
  url: string,
  scope: Scope,
  filter: Date | string[],
) {
  const db = database(url);
  await db.connect();
  try {
    await db.query(
      "BEGIN READ ONLY;SET LOCAL statement_timeout='35s';SET LOCAL TIME ZONE 'UTC'",
    );
    if (product === "Linkd") await directoryScope(db, scope);
    const rows = await db.query<Account>(
      `SELECT * FROM (${query[product]}) x
WHERE email<>'' AND created<now() AND ${filter instanceof Date ? "created >= $1::timestamptz" : "email=ANY($1::text[])"}
ORDER BY created,id,"companyId"`,
      [filter],
    );
    return rows.rows.map((row) => ({ ...row, product }));
  } finally {
    await db.end();
  }
}
export async function collect(
  connections: Connections,
  scope: Scope,
  filter: { pilot: string } | { start: Date; suite: Date; tracked: string[] },
) {
  const read = (product: Product, f: Date | string[]) =>
    readProduct(product, connections[product], scope, f);
  const inbox = new Set("pilot" in filter ? [filter.pilot] : filter.tracked);
  if ("start" in filter) {
    const batches = await Promise.all(
      products.map((p) =>
        read(p, p === "JewelLink" ? filter.start : filter.suite),
      ),
    );
    for (const row of batches.flat()) if (payload(row)) inbox.add(row.email);
  }
  if (!inbox.size) return [];
  return (await Promise.all(products.map((p) => read(p, [...inbox])))).flat();
}
