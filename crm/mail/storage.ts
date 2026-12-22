import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Where raw .eml files and attachments live. Postgres only keeps the key. */
export interface BlobStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
}

export class MemoryStore implements BlobStore {
  files = new Map<string, Buffer>();
  async put(key: string, body: Buffer) { this.files.set(key, body); }
  async get(key: string) { const b = this.files.get(key); if (!b) throw new Error(`missing ${key}`); return b; }
}

export class LocalFsStore implements BlobStore {
  constructor(private root = process.env.BLOB_DIR ?? ".data/blobs") {}
  async put(key: string, body: Buffer) { const p = join(this.root, key); await mkdir(dirname(p), { recursive: true }); await writeFile(p, body); }
  async get(key: string) { return readFile(join(this.root, key)); }
}

/** Supabase Storage over its REST API (private bucket, service-role key, server-side only). */
export class SupabaseStore implements BlobStore {
  constructor(
    private url = process.env.SUPABASE_URL ?? "",
    private key = process.env.SUPABASE_SERVICE_KEY ?? "",
    private bucket = process.env.MAIL_BUCKET ?? "mail",
  ) { if (!url || !key) throw new Error("SUPABASE_URL / SUPABASE_SERVICE_KEY not set"); }
  private obj(key: string) { return `${this.url}/storage/v1/object/${this.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`; }
  private bucketReady = false;
  /** Creates the private bucket on first use, so there is no manual setup step. */
  private async ensureBucket() {
    if (this.bucketReady) return;
    const res = await fetch(`${this.url}/storage/v1/bucket`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" },
      body: JSON.stringify({ id: this.bucket, name: this.bucket, public: false }),
    });
    // 200 = created; 400/409 = already exists.
    if (!res.ok && ![400, 409].includes(res.status)) throw new Error(`storage bucket: ${res.status} ${await res.text()}`);
    this.bucketReady = true;
  }
  async put(key: string, body: Buffer, contentType: string) {
    await this.ensureBucket();
    const res = await fetch(this.obj(key), {
      method: "POST",
      headers: { authorization: `Bearer ${this.key}`, "content-type": contentType, "x-upsert": "true" },
      body: new Uint8Array(body),
    });
    if (!res.ok) throw new Error(`storage put ${key}: ${res.status} ${await res.text()}`);
  }
  async get(key: string) {
    const res = await fetch(this.obj(key), { headers: { authorization: `Bearer ${this.key}` } });
    if (!res.ok) throw new Error(`storage get ${key}: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

export function defaultStore(): BlobStore {
  return process.env.SUPABASE_URL ? new SupabaseStore() : new LocalFsStore();
}
