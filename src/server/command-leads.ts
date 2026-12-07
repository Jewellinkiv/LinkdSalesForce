import { createHmac } from "node:crypto";
import { db, type Connection } from "./db";
import { enqueue } from "./domain";

export function commandLeadRoutingEnabled() {
  return process.env.COMMAND_LEAD_ROUTING === "true";
}

export function excludedCommandLead(row: Record<string, any>) {
  return (
    row.review_status === "archived" ||
    String(row.company_name || "")
      .trim()
      .toLowerCase() === "test" ||
    /@(?:example\.(?:com|net|org)|[^@]+\.test)$/i.test(row.email || "") ||
    (String(row.name || "")
      .trim()
      .toLowerCase() === "asd" &&
      String(row.phone || "")
        .replace(/\D/g, "")
        .startsWith("555"))
  );
}

export async function queueCommandLead(tx: Connection, id: string) {
  if (!commandLeadRoutingEnabled()) return;
  const row = (
    await tx.query("SELECT version FROM inbound_records WHERE id=$1", [id])
  ).rows[0];
  if (row)
    await enqueue(
      tx,
      "command_lead_intake",
      { recordId: id },
      `command-lead:${id}:${row.version}`,
    );
}

export function commandLeadPayload(row: Record<string, any>) {
  const details = row.details || {};
  const booking = row.kind === "booking";
  const status = ["scheduled", "canceled", "rescheduled"].includes(row.status)
    ? row.status
    : "inquiry";
  const date = (value: any) => (value ? new Date(value).toISOString() : "");
  const fields = Object.entries(details.fields || {}).map(
    ([k, v]) => `${k}: ${v}`,
  );
  const questions = (details.questions || []).map(
    (q: { question: string; answer: string }) => `${q.question}: ${q.answer}`,
  );
  return {
    source: booking ? "booking" : "website",
    externalId: row.id,
    version: row.version,
    occurredAt: date(row.provider_updated_at || row.created_at),
    company:
      row.company_name || row.linked_company_name || row.retailer_name || "",
    contact: row.name || "",
    email: row.email || "",
    phone: row.phone || "",
    ownerEmail: row.owner_email || "",
    sourceLabel: `${row.brand} · ${booking ? "Demo booking" : row.title}`.slice(
      0,
      200,
    ),
    sourceUrl: details.pageUrl || "",
    event: booking ? status : "inquiry",
    followUp:
      booking && status === "scheduled" ? date(row.starts_at).slice(0, 10) : "",
    stage: booking && status === "scheduled" ? "Demo Scheduled" : "Prospecting",
    doNotContact: Boolean(row.do_not_contact),
    emailSuppressed: Boolean(row.email_suppressed),
    smsOptedOut: Boolean(row.sms_opted_out),
    notes: [
      row.title,
      details.message,
      ...fields,
      ...questions,
      booking
        ? `Booking ${status}: ${date(row.starts_at)}${row.timezone ? " · " + row.timezone : ""}`
        : "",
      details.cancellation?.reason
        ? `Cancellation: ${details.cancellation.reason}`
        : "",
      details.joinUrl ? `Meeting link: ${details.joinUrl}` : "",
      row.notes,
      row.outcome,
      Object.keys(details.tracking || {}).length
        ? `Attribution: ${JSON.stringify(details.tracking)}`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export async function deliverCommandLead(id: string) {
  if (!commandLeadRoutingEnabled())
    throw new Error("Command Center routing paused");
  const secret = process.env.COMMAND_LEAD_INTAKE_SECRET;
  const origin = process.env.COMMAND_LEAD_INTAKE_ORIGIN;
  if (!secret || secret.length < 32 || !origin)
    throw new Error("Command Center connection unavailable");
  const url = new URL("/api/command-centre/leads/intake", origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.origin !== origin
  )
    throw new Error("Invalid intake origin");
  const row = (
    await db.query(
      `SELECT i.*,u.email owner_email,c.name linked_company_name,r.name retailer_name,
      coalesce(c.do_not_contact,false) OR coalesce(ct.do_not_contact,false) AS do_not_contact,
      coalesce(ct.email_suppressed,false) AS email_suppressed,coalesce(ct.sms_opted_out,false) AS sms_opted_out
    FROM inbound_records i JOIN users u ON u.id=i.owner_id
    LEFT JOIN companies c ON c.id=i.company_id LEFT JOIN retailers r ON r.id=i.retailer_id
    LEFT JOIN contacts ct ON ct.email<>'' AND lower(ct.email)=lower(i.email)
    WHERE i.id=$1`,
      [id],
    )
  ).rows[0];
  // Archived QA/test records are deliberately excluded from the live pipeline.
  if (!row || excludedCommandLead(row)) return;
  const raw = JSON.stringify(commandLeadPayload(row));
  const at = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update(`command-leads/v1:${at}:${raw}`)
    .digest("hex");
  const response = await fetch(url, {
    method: "POST",
    body: raw,
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      "content-type": "application/json",
      "x-lead-at": at,
      "x-lead-signature": signature,
    },
  });
  if (!response.ok)
    throw new Error(`Command Center delivery status ${response.status}`);
  const result = await response.json();
  if (typeof result.id !== "string")
    throw new Error("Command Center receipt missing");
}
