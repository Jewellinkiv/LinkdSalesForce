import { z } from "zod";

const status = z.enum(["unsubscribed", "cleaned"]);
const result = z.object({
  total_items: z.number().int().nonnegative(),
  members: z.array(
    z.object({ id: z.string().min(1), email_address: z.string(), status }),
  ),
});
export type Block = { address: string; reason: "unsubscribed" | "bounced" };
const email = z.string().email().max(254);

// Only read withdrawals and delivery failures. Never infer consent from an app account.
export async function withdrawals(
  key: string,
  list: string,
  since: Date | null,
  request = fetch,
) {
  const dc = key.match(/-(us\d+)$/)?.[1];
  if (!dc || !/^[a-z0-9]+$/i.test(list)) throw Error("Invalid configuration");
  const seen = new Set<string>();
  const blocks = new Map<string, Block>();
  let malformed = 0;
  for (const kind of status.options) {
    let total: number | undefined,
      offset = 0;
    do {
      const url = new URL(
        "https://" + dc + ".api.mailchimp.com/3.0/lists/" + list + "/members",
      );
      url.search = new URLSearchParams({
        count: "1000",
        offset: String(offset),
        status: kind,
        fields: "total_items,members.id,members.email_address,members.status",
        ...(since ? { since_last_changed: since.toISOString() } : {}),
      }).toString();
      const response = await request(url, {
        method: "GET",
        redirect: "error",
        headers: {
          authorization:
            "Basic " + Buffer.from("reader:" + key).toString("base64"),
        },
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error("Source unavailable");
      const data = result.parse(await response.json());
      total ??= data.total_items;
      offset += data.members.length;
      if (
        total !== data.total_items ||
        offset > total ||
        (!data.members.length && offset < total)
      )
        throw Error("Incomplete snapshot");
      for (const m of data.members) {
        if (m.status !== kind || seen.has(m.id))
          throw Error("Inconsistent snapshot");
        seen.add(m.id);
        const address = m.email_address.trim().toLowerCase();
        if (!email.safeParse(address).success) {
          malformed++;
          continue;
        }
        if (!blocks.has(address))
          blocks.set(address, {
            address,
            reason: kind === "cleaned" ? "bounced" : "unsubscribed",
          });
      }
    } while (offset < total);
  }
  return { blocks: [...blocks.values()], malformed };
}
