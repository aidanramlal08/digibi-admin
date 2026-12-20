/**
 * Thin client for the Hostinger Mail API (https://api.mail.hostinger.com).
 * Paths and shapes follow the published OpenAPI spec / @hostinger/mail-sdk 1.22.x.
 * Auth: a Mail API token minted in hPanel (or via the Hostinger API `mail_api-tokens_create`).
 */
export interface HMailbox { resourceId: string; address: string }
export interface HPagination { page: number; perPage: number; total: number; totalPages: number }
export interface HFolder {
  path: string; name: string; delimiter: string; specialUse: string | null;
  messageCount: number; unreadCount: number;
}
export interface HAddress { name?: string; address: string }
export interface HMessage {
  uid: number; path: string; date: string; flags: string[]; unseen: boolean; size: number;
  subject: string; from?: HAddress; to?: HAddress[]; cc?: HAddress[]; bcc?: HAddress[];
  messageId?: string; inReplyTo?: string;
}
export interface HSearch {
  since?: string; before?: string; uid?: string; flags?: string[];
  subject?: string; from?: string; to?: string; cc?: string; body?: string; text?: string; header?: string;
}

export class HostingerMailError extends Error {
  constructor(public status: number, public code: string | undefined, message: string) { super(message); }
}

type FetchLike = typeof fetch;

export class HostingerMail {
  constructor(
    private token = process.env.HOSTINGER_MAIL_TOKEN ?? "",
    private baseUrl = process.env.HOSTINGER_MAIL_BASE_URL ?? "https://api.mail.hostinger.com",
    private fetchImpl: FetchLike = fetch,
    private maxRetries = 5,
    private timeoutMs = Number(process.env.HOSTINGER_MAIL_TIMEOUT_MS ?? 20_000),
  ) {
    if (!token) throw new Error("HOSTINGER_MAIL_TOKEN is not set");
  }

  private async request(method: string, path: string, opts: { query?: Record<string, unknown>; body?: unknown; accept?: string } = {}): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
        method,
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: opts.accept ?? "application/json",
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
      } catch (e) {
        // Network error or our own timeout: retry with backoff, then give up.
        if (attempt < this.maxRetries) { await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** attempt))); continue; }
        throw e;
      }
      // 429: back off (repeated violations can block the IP), 502/504: upstream IMAP hiccup.
      if ((res.status === 429 || res.status === 502 || res.status === 504) && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(60_000, 1000 * 2 ** attempt);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (!res.ok) {
        let code: string | undefined, msg = res.statusText;
        try { const j: any = await res.json(); code = j.code; msg = j.error ?? j.message ?? msg; } catch { /* non-JSON */ }
        throw new HostingerMailError(res.status, code, `${method} ${path}: ${res.status} ${msg}`);
      }
      return res;
    }
  }

  private mb(id: string) { return `/api/v1/mailboxes/${encodeURIComponent(id)}`; }
  private folder(f: string) { return encodeURIComponent(f); }

  async me(): Promise<{ orderResourceId: string; mailboxes: HMailbox[] }> {
    const j: any = await (await this.request("GET", "/api/v1/me")).json();
    return j.data;
  }

  async listFolders(mailboxId: string): Promise<HFolder[]> {
    const out: HFolder[] = [];
    for (let page = 1; ; page++) {
      const j: any = await (await this.request("GET", `${this.mb(mailboxId)}/folders`, { query: { page, perPage: 100 } })).json();
      out.push(...j.data);
      if (!j.pagination || page >= j.pagination.totalPages) return out;
    }
  }

  async searchMessages(mailboxId: string, folder: string, criteria: HSearch, page = 1, perPage = 100, sort = "uid"):
    Promise<{ data: HMessage[]; pagination: HPagination }> {
    const res = await this.request("POST", `${this.mb(mailboxId)}/folders/${this.folder(folder)}/messages/search`,
      { query: { page, perPage, sort }, body: criteria });
    return (await res.json()) as any;
  }

  /** Raw RFC 822 source. Does not mark the message as read. */
  async getMessageSource(mailboxId: string, folder: string, uid: number): Promise<Buffer> {
    const res = await this.request("GET", `${this.mb(mailboxId)}/folders/${this.folder(folder)}/messages/${uid}/source`,
      { accept: "message/rfc822" });
    return Buffer.from(await res.arrayBuffer());
  }

  async createWebhook(mailboxId: string, url: string, name = "TGB admin CRM"):
    Promise<{ id: string; secret: string }> {
    const j: any = await (await this.request("POST", `${this.mb(mailboxId)}/webhooks`,
      { body: { name, url, events: ["message.received"], status: "active" } })).json();
    return j.data;
  }

  async send(mailboxId: string, body: {
    to?: string[]; cc?: string[]; bcc?: string[]; displayName?: string; subject: string; text?: string; html?: string;
    inReplyTo?: { folder: string; uid: number };
  }) {
    return (await this.request("POST", `${this.mb(mailboxId)}/send`, { body })).json();
  }
}
