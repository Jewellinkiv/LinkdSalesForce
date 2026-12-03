"use client";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Dialog, request } from "./management";
import { linkdLeadStages } from "@/lib/lead-pipeline";
import type { InboundRecord } from "@/lib/inbound";
import type { Workspace } from "@/lib/types";

type Lead = InboundRecord & {
  pipeline_stage: string;
  follow_up_at: string | null;
  next_action: string;
};
type Data = {
  records: Lead[];
  counts: { stage: string; count: number }[];
  total: number;
};
const when = (s: string | null) =>
  s
    ? new Date(s).toLocaleString([], {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "Closed";
const local = (s: string | null) => {
  const d = new Date(s || Date.now() + 86400000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};

export function LinkdLeadPipeline({
  workspace,
  onBack,
}: {
  workspace: Workspace;
  onBack: () => void;
}) {
  const [data, setData] = useState<Data | null>(null),
    [stage, setStage] = useState(""),
    [owner, setOwner] = useState(""),
    [q, setQ] = useState(""),
    [offset, setOffset] = useState(0),
    [error, setError] = useState(""),
    [lead, setLead] = useState<Lead | null>(null),
    [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const n = ++sequence.current;
    try {
      const d = await request(
        "inbound/pipeline?" +
          new URLSearchParams({ stage, owner, q, offset: String(offset) }),
      );
      if (n === sequence.current) {
        setData(d);
        setError("");
      }
    } catch (e) {
      if (n === sequence.current) setError((e as Error).message);
    }
  }, [stage, owner, q, offset]);
  useEffect(() => {
    const t = setTimeout(() => void load(), 180);
    return () => {
      clearTimeout(t);
      sequence.current++;
    };
  }, [load]);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!lead) return;
    const f = new FormData(e.currentTarget),
      at = String(f.get("followUpAt") || "");
    setBusy(true);
    try {
      await request("inbound/pipeline", {
        id: lead.id,
        version: lead.version,
        ownerId: String(f.get("ownerId")),
        stage: String(f.get("stage")),
        nextAction: String(f.get("nextAction") || ""),
        followUpAt: at ? new Date(at).toISOString() : null,
        notes: String(f.get("notes") || ""),
      });
      setLead(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel" style={{ padding: 24 }}>
      <div className="panel-head">
        <div>
          <h2>Linkd lead pipeline</h2>
          <p>
            Website and Meta inquiries, from first contact to onboarding. Stage
            changes are recorded by your team.
          </p>
        </div>
        <button className="button" onClick={onBack}>
          All intake
        </button>
      </div>
      {error && (
        <p role="alert" className="inbound-alert">
          {error}
        </p>
      )}
      <div className="operations-toolbar">
        <input
          aria-label="Search Linkd leads"
          placeholder="Store, person, email or campaign"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOffset(0);
          }}
        />
        <select
          aria-label="Lead owner"
          value={owner}
          onChange={(e) => {
            setOwner(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">All owners</option>
          {workspace.users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </select>
        <button className="button" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      <div
        style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "20px 0" }}
      >
        {["", ...linkdLeadStages].map((s) => (
          <button
            key={s}
            className={"button " + (stage === s ? "primary" : "")}
            aria-pressed={stage === s}
            onClick={() => {
              setStage(s);
              setOffset(0);
            }}
          >
            {s || "All stages"} ·{" "}
            {s
              ? data?.counts.find((c) => c.stage === s)?.count || 0
              : data?.counts.reduce((n, c) => n + c.count, 0) || 0}
          </button>
        ))}
      </div>
      <p>
        {data
          ? `${data.total} leads · showing ${data.records.length ? offset + 1 : 0}–${offset + data.records.length}`
          : "Loading leads…"}
      </p>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))",
          gap: 16,
        }}
      >
        {data?.records.map((r) => (
          <article
            key={r.id}
            style={{
              border: "1px solid var(--border, #dce2ea)",
              borderRadius: 12,
              padding: 18,
            }}
          >
            <strong>{r.company_name || r.name}</strong>
            <p>
              {r.name} · {r.owner_name}
            </p>
            <p>
              <a href={"mailto:" + r.email}>{r.email}</a>
              {r.phone && (
                <>
                  {" "}
                  · <a href={"tel:" + r.phone}>{r.phone}</a>
                </>
              )}
            </p>
            <p>
              <strong>{r.pipeline_stage}</strong> · {r.title}
            </p>
            <p>
              Source: {r.details.tracking?.utm_source || "Website"}
              {r.details.tracking?.utm_campaign
                ? ` / ${r.details.tracking.utm_campaign}`
                : ""}
            </p>
            <p>{r.next_action}</p>
            <p
              style={{
                color:
                  r.follow_up_at && Date.parse(r.follow_up_at) < Date.now()
                    ? "#aa3424"
                    : undefined,
              }}
            >
              Follow up: {when(r.follow_up_at)}
            </p>
            <button
              className="button"
              onClick={() => {
                setError("");
                setLead(r);
              }}
            >
              Review lead
            </button>
          </article>
        ))}
      </div>
      {data && !data.records.length && (
        <p>
          No leads in this view. New Linkd inquiries appear here automatically.
        </p>
      )}
      <div className="operations-toolbar" style={{ marginTop: 20 }}>
        <button
          className="button"
          disabled={!offset}
          onClick={() => setOffset(Math.max(0, offset - 50))}
        >
          Previous
        </button>
        <button
          className="button"
          disabled={!data || offset + 50 >= data.total}
          onClick={() => setOffset(offset + 50)}
        >
          Next
        </button>
      </div>
      {lead && (
        <Dialog
          title={lead.company_name || lead.name}
          onClose={() => {
            if (!busy) setLead(null);
          }}
        >
          <form onSubmit={save} className="management-form">
            <p>
              {lead.name} · {lead.email} · {lead.phone}
            </p>
            <p>{lead.details.message}</p>
            {Object.entries(lead.details.fields || {}).map(([k, v]) => (
              <p key={k}>
                <strong>{k}:</strong> {v}
              </p>
            ))}
            <p>
              {Object.entries(lead.details.tracking || {})
                .filter(([, v]) => v)
                .map(([k, v]) => `${k}: ${v}`)
                .join(" · ")}
            </p>
            <label>
              Owner
              <select name="ownerId" defaultValue={lead.owner_id}>
                {workspace.users
                  .filter(
                    (u) =>
                      workspace.user.role === "admin" || u.id === lead.owner_id,
                  )
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Stage
              <select name="stage" defaultValue={lead.pipeline_stage}>
                {linkdLeadStages.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Next action
              <input
                name="nextAction"
                maxLength={1200}
                defaultValue={lead.next_action}
              />
            </label>
            <label>
              Follow-up date and time
              <input
                name="followUpAt"
                type="datetime-local"
                defaultValue={local(lead.follow_up_at)}
              />
            </label>
            <label>
              Notes
              <textarea
                name="notes"
                maxLength={10000}
                defaultValue={lead.notes}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <button
              className="button primary"
              disabled={
                busy ||
                !["admin", "sales"].includes(workspace.user.role) ||
                (workspace.user.role !== "admin" &&
                  lead.owner_id !== workspace.user.id)
              }
            >
              {busy ? "Saving…" : "Save follow-up"}
            </button>
          </form>
        </Dialog>
      )}
    </section>
  );
}
