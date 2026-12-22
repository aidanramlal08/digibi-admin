/**
 * Which agent actions run on their own and which wait in the approvals inbox.
 * Decided default (Dec 2026): internal, undoable changes run unattended; anything that
 * leaves the mailbox, deletes, merges, closes a deal, or overrides the owner's own edits waits.
 */
export type Policy = "auto" | "approve";

export const TOOL_POLICY: Record<string, Policy | "depends"> = {
  label_thread: "auto",
  create_company: "auto",
  create_contact: "auto",
  update_contact: "depends",   // auto only when filling empty, unlocked fields
  add_note: "auto",
  create_task: "auto",
  flag_followup: "auto",
  create_deal: "auto",
  move_deal_stage: "depends",  // auto only one-or-more steps forward to a non-won/lost stage
  archive_contact: "approve",
  merge_contacts: "approve",
  send_email: "approve",
};

/** Per-deployment overrides, e.g. AGENT_POLICY_OVERRIDES="archive_contact=auto,create_deal=approve". */
export function override(tool: string): Policy | undefined {
  for (const pair of (process.env.AGENT_POLICY_OVERRIDES ?? "").split(",")) {
    const [t, p] = pair.split("=").map((s) => s?.trim());
    if (t === tool && (p === "auto" || p === "approve")) return p;
  }
  return undefined;
}
