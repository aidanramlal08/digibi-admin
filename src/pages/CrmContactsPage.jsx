import React, { useEffect, useState, useCallback } from "react";
import { C } from "../tokens.js";
import { Eyebrow, PageTitle, PageDek, Pill, Notice, Spinner, Button } from "../ui.jsx";
import { crm } from "../crmApi.js";

const fmt = (d) => (d ? new Date(d).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short" }) : "—");
const STAGE_TONE = { lead: "warn", qualified: "warn", client: "ok", past_client: "neutral" };

function ContactList({ items, selected, onSelect }) {
  return (
    <div style={{ border: `1px solid ${C.line}`, borderRadius: 10, background: C.paper, overflow: "hidden" }}>
      {items.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: C.inkFaint }}>No contacts yet. They appear as mail is ingested and classified.</div>
      ) : items.map((c) => (
        <button key={c.id} onClick={() => onSelect(c.id)}
          style={{ display: "block", width: "100%", textAlign: "left", border: 0, borderBottom: `1px solid ${C.line}`, padding: "10px 14px",
                   background: selected === c.id ? C.accentWash : "transparent", cursor: "pointer", fontFamily: C.body }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: C.ink }}>{c.name}</div>
          <div style={{ fontSize: 12, color: C.inkDim }}>{[c.company, c.email].filter(Boolean).join(" · ")}</div>
          <div style={{ marginTop: 4, display: "flex", gap: 6, alignItems: "center" }}>
            <Pill tone={STAGE_TONE[c.lifecycle_stage]}>{c.lifecycle_stage}</Pill>
            <span style={{ fontSize: 11, color: C.inkFaint }}>{fmt(c.last_contact_at)}</span>
          </div>
        </button>
      ))}
    </div>
  );
}

function Timeline({ items, onOpen }) {
  if (!items.length) return <div style={{ fontSize: 13, color: C.inkFaint }}>Nothing yet.</div>;
  return items.map((t) => (
    <div key={`${t.kind}-${t.id}`} onClick={() => t.kind === "email" && onOpen(t.id)}
      style={{ borderLeft: `3px solid ${t.kind === "email" ? (t.direction === "out" ? C.accent : C.ok) : t.kind === "flag" ? C.danger : C.lineStrong}`,
               padding: "8px 12px", marginBottom: 8, background: C.paper, borderRadius: 6, cursor: t.kind === "email" ? "pointer" : "default" }}>
      <div style={{ fontSize: 11, color: C.inkFaint }}>
        {fmt(t.at)} · {t.kind === "email" ? (t.direction === "out" ? "You sent" : "Received") : t.kind.replace("_", " ")}
        {t.label ? <> · {t.label.replace(/_/g, " ")}</> : null}{t.actor && t.actor !== "user" ? <> · {t.actor}</> : null}
      </div>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: C.ink }}>{t.title || "(no subject)"}</div>
      {t.body ? <div style={{ fontSize: 12.5, color: C.inkDim, marginTop: 2 }}>{t.body}</div> : null}
    </div>
  ));
}

function MessageView({ id, onClose }) {
  const [m, setM] = useState(null);
  useEffect(() => { crm(`message?id=${id}`).then((r) => setM(r.data)); }, [id]);
  if (!m) return <Spinner />;
  if (!m.message) return <Notice kind="error">{m.error || "Could not load the email."}</Notice>;
  return (
    <div style={{ background: C.paper, border: `1px solid ${C.line}`, borderRadius: 10, padding: 16 }}>
      <Button variant="ghost" onClick={onClose}>← Back to timeline</Button>
      <h3 style={{ fontFamily: C.display, margin: "12px 0 4px" }}>{m.message.subject}</h3>
      <div style={{ fontSize: 12, color: C.inkDim, marginBottom: 12 }}>
        {m.message.from_name || m.message.from_address} → {m.message.to_addresses.join(", ")} · {fmt(m.message.sent_at)}
      </div>
      <pre style={{ whiteSpace: "pre-wrap", fontFamily: C.body, fontSize: 13, color: C.ink }}>{m.message.body_text}</pre>
      <div style={{ fontSize: 12, color: C.inkFaint, marginTop: 12 }}>Thread: {m.thread.length} message{m.thread.length === 1 ? "" : "s"}</div>
    </div>
  );
}

// Pulls and labels mail in ~45s rounds until everything, history included, is in.
function SyncButton({ onDone }) {
  const [state, setState] = useState(null);
  const run = async () => {
    let stored = 0, classified = 0;
    setState({ running: true, stored, classified });
    for (let round = 0; round < 200; round++) {
      const r = await crm("sync");
      if (!r.ok) { setState({ error: r.data.error || `HTTP ${r.status}` }); return; }
      stored += r.data.stored; classified += r.data.classified;
      setState({ running: !r.data.done, stored, classified, unlabelled: r.data.unlabelled });
      onDone();
      if (r.data.done || (r.data.stored === 0 && r.data.classified === 0)) break;
    }
    setState((s) => ({ ...s, running: false }));
  };
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}>
      <Button disabled={state?.running} onClick={run}>{state?.running ? "Syncing…" : "Sync mailbox"}</Button>
      {state?.error ? <span style={{ fontSize: 12.5, color: C.danger }}>{state.error}</span>
        : state ? <span style={{ fontSize: 12.5, color: C.inkDim }}>
            {state.stored} new emails stored, {state.classified} labelled{state.unlabelled ? `, ${state.unlabelled} still to label` : ""}
          </span> : null}
    </div>
  );
}

export default function CrmContactsPage() {
  const [q, setQ] = useState("");
  const [list, setList] = useState(null);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [openMsg, setOpenMsg] = useState(null);

  const load = useCallback(async () => {
    const r = await crm(`contacts?q=${encodeURIComponent(q)}`);
    setList(r.ok ? r.data.items : { error: r.data.error || `HTTP ${r.status}` });
  }, [q]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => {
    if (!selected) return;
    setDetail(null); setOpenMsg(null);
    crm(`contacts?id=${selected}`).then((r) => setDetail(r.data));
  }, [selected]);

  return (
    <div>
      <Eyebrow>CRM</Eyebrow>
      <PageTitle>Contacts</PageTitle>
      <PageDek>Everyone you deal with, with every email to and from them.</PageDek>
      <SyncButton onDone={() => load()} />
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email or company"
        style={{ width: "100%", maxWidth: 360, padding: "8px 12px", borderRadius: 8, border: `1px solid ${C.lineStrong}`, fontFamily: C.body, marginBottom: 14 }} />
      {list === null ? <Spinner /> : list.error ? <Notice kind="error">CRM not reachable: {list.error}</Notice> : (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(240px, 320px) 1fr", gap: 16, alignItems: "start" }}>
          <ContactList items={list} selected={selected} onSelect={setSelected} />
          <div>
            {!selected ? <div style={{ fontSize: 13, color: C.inkFaint }}>Pick a contact.</div>
              : !detail ? <Spinner />
              : !detail.contact ? <Notice kind="error">{detail.error}</Notice>
              : openMsg ? <MessageView id={openMsg} onClose={() => setOpenMsg(null)} />
              : (
                <div>
                  <h2 style={{ fontFamily: C.display, margin: "0 0 4px" }}>
                    {detail.contact.display_name || [detail.contact.first_name, detail.contact.last_name].filter(Boolean).join(" ") || detail.contact.emails?.[0]}
                  </h2>
                  <div style={{ fontSize: 13, color: C.inkDim, marginBottom: 10 }}>
                    {[detail.contact.title, detail.contact.company_name, ...(detail.contact.emails || []), detail.contact.phone].filter(Boolean).join(" · ")}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
                    <Pill tone={STAGE_TONE[detail.contact.lifecycle_stage]}>{detail.contact.lifecycle_stage}</Pill>
                    {detail.deals.map((d) => <Pill key={d.id} tone={d.status === "won" ? "ok" : d.status === "lost" ? "miss" : "warn"}>{d.title}: {d.stage}</Pill>)}
                    {detail.contact.created_by !== "user" ? <Pill>added by {detail.contact.created_by}</Pill> : null}
                  </div>
                  <Timeline items={detail.timeline} onOpen={setOpenMsg} />
                </div>
              )}
          </div>
        </div>
      )}
    </div>
  );
}
