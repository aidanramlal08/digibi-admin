// Calls to the CRM routes (api/crm/*). Same admin cookie as the rest of the console.
export async function crm(path, { method = "GET", body } = {}) {
  const res = await fetch(`${import.meta.env.BASE_URL}api/crm/${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}
