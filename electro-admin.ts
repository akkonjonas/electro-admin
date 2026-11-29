// @ts-nocheck
// Electro JS · electro-admin: licencias, vencimientos, renovación automática y seguimiento de alumnos.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "content-type": "application/json" } });
const hex = (u8) => [...u8].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (t) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))));
const norm = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
let sql = null, ready = false;
async function q(text, params = []) {
  if (!sql) { const m = await import("npm:postgres@3.4.4"); sql = m.default(Deno.env.get("SUPABASE_DB_URL"), { max: 2, prepare: false }); }
  return await sql.unsafe(text, params);
}
async function ensure() {
  if (ready) return;
  await q(`create table if not exists ejs_licenses (
    user_id uuid primary key references users(id) on delete cascade,
    starts_at timestamptz not null default now(),
    expires_at timestamptz,
    auto_days int,
    updated_at timestamptz not null default now())`);
  await q(`create table if not exists ejs_code_terms (
    code_hash text primary key,
    days int, auto_days int, created_at timestamptz not null default now())`);
  await q("alter table ejs_licenses enable row level security");
  await q("alter table ejs_code_terms enable row level security");
  ready = true;
}
// Crea la licencia de los alumnos que todavía no tienen (según la duración elegida al generar su código)
async function materialize() {
  await q(`insert into ejs_licenses(user_id, starts_at, expires_at, auto_days)
    select u.id, coalesce(c.used_at, u.created_at),
           case when t.days > 0 then coalesce(c.used_at, u.created_at) + make_interval(days => t.days) else null end,
           t.auto_days
    from users u
    left join lateral (select * from codes c where c.used_by = u.id and c.for_user is null order by c.used_at asc limit 1) c on true
    left join ejs_code_terms t on t.code_hash = c.code_hash
    where not exists (select 1 from ejs_licenses l where l.user_id = u.id)
    on conflict do nothing`);
  // Renovación automática: si venció y tiene período, se corre al próximo período
  await q(`update ejs_licenses set
      expires_at = expires_at + make_interval(days => auto_days * (floor(extract(epoch from (now() - expires_at)) / 86400 / auto_days)::int + 1)),
      updated_at = now()
    where auto_days > 0 and expires_at is not null and expires_at < now()`);
}
const lic = (r) => {
  if (!r || !r.expires_at) return { status: "unlimited", expires_at: null, days_left: null, auto_days: r ? r.auto_days : null };
  const left = Math.ceil((new Date(r.expires_at).getTime() - Date.now()) / 864e5);
  return { status: left > 0 ? "ok" : "expired", expires_at: r.expires_at, days_left: left, auto_days: r.auto_days };
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    await ensure();

    /* ---------- pública: la app consulta su licencia ---------- */
    if (b.action === "license_check") {
      await materialize();
      let u = null;
      if (b.token) u = (await q("select s.user_id as id from sessions s where s.token_hash = $1 and s.expires_at > now()", [await sha("tok:" + b.token)]))[0];
      if (!u && b.name) u = (await q("select id from users where lower(name) = lower($1)", [String(b.name).trim()]))[0];
      if (!u) return json({ status: "unknown" });
      const r = (await q("select * from ejs_licenses where user_id = $1", [u.id]))[0];
      return json(lic(r));
    }

    /* ---------- administrador ---------- */
    const KEY = Deno.env.get("ADMIN_KEY");
    if (!KEY || String(b.key || "") !== KEY) return json({ error: "Clave de administrador incorrecta." }, 403);

    if (b.action === "codes_list") {
      const rows = await q(`select c.*, u.name as used_by_name, t.days as term_days, t.auto_days as term_auto
        from codes c left join users u on u.id = c.used_by left join ejs_code_terms t on t.code_hash = c.code_hash
        order by c.created_at desc limit 500`);
      return json({ codes: rows.map((r) => ({ ...r, id: r.code_hash })) });
    }
    if (b.action === "codes_delete") {
      const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
      const r = await q("delete from codes where code_hash = any($1) and used_at is null returning code_hash", [ids]);
      await q("delete from ejs_code_terms t where not exists (select 1 from codes c where c.code_hash = t.code_hash)");
      return json({ deleted: r.length });
    }
    if (b.action === "code_term_set") {
      // Guarda cuánto dura la licencia que se activa con este código
      let h = await sha("code:" + norm(b.code));
      let c = (await q("select code_hash from codes where code_hash = $1", [h]))[0];
      if (!c) c = (await q("select code_hash from codes where used_at is null and coalesce(label,'') = $1 and created_at > now() - interval '5 minutes' order by created_at desc limit 1", [String(b.label || "")]))[0];
      if (!c) return json({ error: "No encontré el código recién creado." }, 404);
      const days = b.days > 0 ? Math.round(b.days) : null, auto = b.auto_days > 0 ? Math.round(b.auto_days) : null;
      await q("insert into ejs_code_terms(code_hash, days, auto_days) values($1,$2::int,$3::int) on conflict (code_hash) do update set days = excluded.days, auto_days = excluded.auto_days", [c.code_hash, days, auto]);
      return json({ ok: true });
    }
    if (b.action === "students") {
      await materialize();
      const rows = await q(`select u.id, u.name, u.created_at, (select count(*) from credentials c where c.user_id = u.id)::int as devices,
          p.updated_at, p.data, l.starts_at as lic_start, l.expires_at as lic_exp, l.auto_days as lic_auto
        from users u left join progress p on p.user_id = u.id left join ejs_licenses l on l.user_id = u.id
        order by u.created_at desc`);
      return json({ students: rows });
    }
    if (b.action === "license_set") {
      // expires_at: fecha ISO o null (sin vencimiento) · add_days: sumar días desde el vencimiento (o desde hoy si ya venció)
      await materialize();
      const id = String(b.user_id || "");
      const cur = (await q("select * from ejs_licenses where user_id = $1", [id]))[0];
      if (!cur) return json({ error: "Alumno inexistente." }, 404);
      let exp = cur.expires_at;
      if (b.add_days) {
        const base = exp && new Date(exp) > new Date() ? new Date(exp) : new Date();
        exp = new Date(base.getTime() + Math.round(b.add_days) * 864e5).toISOString();
      } else if ("expires_at" in b) exp = b.expires_at ? new Date(b.expires_at).toISOString() : null;
      const auto = "auto_days" in b ? (b.auto_days > 0 ? Math.round(b.auto_days) : null) : cur.auto_days;
      const r = (await q("update ejs_licenses set expires_at = $2::timestamptz, auto_days = $3::int, updated_at = now() where user_id = $1 returning *", [id, exp, auto]))[0];
      return json(lic(r));
    }
    if (b.action === "license_renew_expired") {
      await materialize();
      const d = Math.max(1, Math.round(b.days || 30));
      const r = await q("update ejs_licenses set expires_at = now() + make_interval(days => $1::int), updated_at = now() where expires_at is not null and expires_at < now() returning user_id", [d]);
      return json({ renewed: r.length });
    }
    return json({ error: "Acción desconocida." }, 404);
  } catch (e) {
    return json({ error: "Error del servidor: " + (e?.message || e) }, 500);
  }
});
