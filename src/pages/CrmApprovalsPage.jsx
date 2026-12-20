import React, { useEffect, useState, useCallback } from "react";
import { C } from "../tokens.js";
import { Eyebrow, PageTitle, PageDek, Pill, Notice, Spinner, Button } from "../ui.jsx";
import { crm } from "../crmApi.js";

const TOOL_LABEL = {
  create_contact: "Create contact", update_contact: "Update contact", archive_contact: "Archive contact",
  merge_contacts: "Merge contacts", create_deal: "Create deal", move_deal_stage: "Move deal", send_email: "Send email",
  flag_followup: "Flag: no reply", label_thread: "Label email", add_note: "Add note", create_task: "Create task", create_company: "Create company",
};

function summary(a) {
  const p = a.params || {};
  if (a.tool === "move_deal_stage") return `to ${p.stage_name}`;
  if (a.tool === "create_contact") return p.email;
  if (a.tool === "update_contact") return Object.entries(p.fields || {}).map(([k, v]) => `${k}: ${v}`).join(", ");
  if (a.tool === "send_email") return `to ${(p.to || []).join(", ")}: ${p.subject}`;
  if (a.tool === "label_thread") return (p.labels || []).join(", ");
  return p.title || p.stage_name || "";
}

export default function CrmApprovalsPage() {
  const [tab, setTab] = useState("pending");
  const [items, setItems] = useState(null);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setItems(null);
    const r = await crm(`actions?status=${tab}`);
    setItems(r.ok ? r.data.items : { error: r.data.error || `HTTP ${r.status}` });
  }, [tab]);
  useEffect(() => { load(); }, [load]);

  const act = async (id, action) => {
    setBusy(id);
    setErr("");
    const r = await crm("actions", { method: "POST", body: { id, action } });
    setBusy(null);
    if (!r.ok) setErr(r.data.error || "That didn't work.");
    load();
  };

  return (
    <div>
      <Eyebrow>CRM</Eyebrow>
      <PageTitle>Agent approvals</PageTitle>
      <PageDek>Agents handle routine CRM updates on their own. Sending email, archiving, merging and closing deals wait here for you. Anything they did can be undone.</PageDek>
      <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
        <Button variant={tab === "pending" ? "primary" : "ghost"} onClick={() => setTab("pending")}>Waiting for you</Button>
        <Button variant={tab === "recent" ? "primary" : "ghost"} onClick={() => setTab("recent")}>Recent agent activity</Button>
      </div>
      {err ? <Notice kind="error">{err}</Notice> : null}
      {items === null ? <Spinner /> : items.error ? <Notice kind="error">{items.error}</Notice>
        : items.length === 0 ? <div style={{ fontSize: 13, color: C.inkFaint }}>{tab === "pending" ? "Nothing waiting." : "No agent activity yet."}</div>
        : items.map((a) => (
          <div key={a.id} style={{ background: C.paper, border: `1px solid ${C.line}`, borderRadius: 10, padding: "10px 14px", marginBottom: 8,
                                   display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between" }}>
            <div>
              <div style={{ fontSize: 11, color: C.inkFaint }}>{new Date(a.created_at).toLocaleString("en-ZA")} · {a.agent.replace("_", " ")}</div>
              <div style={{ fontSize: 13.5, fontWeight: 700, color: C.ink }}>{TOOL_LABEL[a.tool] || a.tool} <span style={{ fontWeight: 400 }}>{summary(a)}</span></div>
              {a.reason ? <div style={{ fontSize: 12.5, color: C.inkDim }}>{a.reason}</div> : null}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {a.status === "pending" ? (
                <>
                  <Button disabled={busy === a.id} onClick={() => act(a.id, "approve")}>Approve</Button>
                  <Button variant="ghost" disabled={busy === a.id} onClick={() => act(a.id, "reject")}>Reject</Button>
                </>
              ) : (
                <>
                  <Pill tone={a.status === "done" ? "ok" : a.status === "failed" ? "miss" : "neutral"}>{a.status}</Pill>
                  {a.status === "done" && !["send_email", "merge_contacts"].includes(a.tool)
                    ? <Button variant="ghost" disabled={busy === a.id} onClick={() => act(a.id, "undo")}>Undo</Button> : null}
                </>
              )}
            </div>
          </div>
        ))}
    </div>
  );
}
