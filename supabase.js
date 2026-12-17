// Keeps the data in a Supabase (Postgres) database instead of data.json.
// The tables are in supabase/schema.sql. No dependencies: it talks to Supabase's REST API.
//
// The server works on a copy of the data in memory. load() reads everything, and
// sync() then writes only the rows that changed since that load.

const iso = (ms) => new Date(ms).toISOString();

/** Oldest first. Ids were once counted (1, 2, 3...) and now start with the time they were made. */
const byId = (a, b) => (/^\d+$/.test(a.id) && /^\d+$/.test(b.id) ? Number(a.id) - Number(b.id) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** How the data maps to tables. A table comes after the tables it refers to. */
const TABLES = [
  {
    name: "meal_settings",
    key: ["id"],
    rows: (db) => [{
      id: 1,
      company: db.settings.company,
      admin_user: db.settings.adminUser,
      salt: db.settings.salt,
      pass_hash: db.settings.passHash,
      default_password: Boolean(db.settings.defaultPassword),
      cutoff: db.settings.cutoff,
      next_id: db.nextId
    }]
  },
  { name: "meal_users", key: ["id"], rows: (db) => db.users.map((u) => ({ id: u.id, name: u.name, mobile: u.mobile })) },
  { name: "meal_items", key: ["id"], rows: (db) => db.items.map((i) => ({ id: i.id, name: i.name, type: i.type })) },
  { name: "meal_packs", key: ["id"], rows: (db) => db.packs.map((p) => ({ id: p.id, name: p.name, days: p.days })) },
  {
    name: "meal_pack_items",
    key: ["pack_id", "item_id"],
    rows: (db) => db.packs.flatMap((p) =>
      p.itemIds.filter((id) => db.items.some((i) => i.id === id)).map((item_id, sort_order) => ({ pack_id: p.id, item_id, sort_order }))
    )
  },
  {
    name: "meal_choices",
    key: ["date", "user_id"],
    rows: (db) => {
      const rows = [];
      for (const [date, picked] of Object.entries(db.choices)) {
        for (const [user_id, choice] of Object.entries(picked)) {
          // Answers for a removed user or a removed pack mean nothing any more.
          if (!db.users.some((u) => u.id === user_id)) continue;
          if (choice !== false && !db.packs.some((p) => p.id === choice)) continue;
          rows.push({ date, user_id, pack_id: choice === false ? null : choice });
        }
      }
      return rows;
    }
  },
  {
    name: "meal_complaints",
    key: ["id"],
    rows: (db) => db.complaints.map((c) => ({
      id: c.id,
      item_id: db.items.some((i) => i.id === c.itemId) ? c.itemId : null,
      item_name: c.itemName,
      user_id: db.users.some((u) => u.id === c.userId) ? c.userId : null,
      user_name: c.userName,
      text: c.text,
      created_at: iso(c.at),
      resolved: Boolean(c.resolved)
    }))
  },
  {
    name: "meal_sessions",
    key: ["token"],
    rows: (db) => Object.entries(db.sessions)
      .filter(([, s]) => s.role === "admin" || db.users.some((u) => u.id === s.userId))
      .map(([token, s]) => ({ token, role: s.role, user_id: s.role === "admin" ? null : s.userId, expires_at: iso(s.expires) }))
  }
];

/** Every table's rows as text, by key: { table name -> Map(key -> row as JSON) }. */
function snapshot(db) {
  const all = {};
  for (const table of TABLES) {
    all[table.name] = new Map(table.rows(db).map((row) => [table.key.map((k) => row[k]).join("|"), JSON.stringify(row)]));
  }
  return all;
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const quote = (value) => `"${String(value).replace(/[\\"]/g, "\\$&")}"`;

function connect(url, key) {
  const base = url.replace(/\/+$/, "") + "/rest/v1/";
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  let stored = Object.fromEntries(TABLES.map((t) => [t.name, new Map()])); // what the database is known to hold

  async function call(method, pathAndQuery, body, prefer) {
    const res = await fetch(base + pathAndQuery, {
      method,
      headers: prefer ? { ...headers, Prefer: prefer } : headers,
      body: body ? JSON.stringify(body) : undefined
    }).catch((err) => {
      throw new Error(`Could not reach Supabase at ${url}: ${err.cause?.message || err.message}`);
    });
    if (!res.ok) {
      const table = pathAndQuery.split("?")[0];
      const hint = res.status === 404 ? " Has supabase/schema.sql been run in this project?" : res.status === 401 || res.status === 403 ? " Check SUPABASE_SERVICE_KEY: it must be the secret (service role) key." : "";
      throw new Error(`Supabase ${method} ${table} failed (${res.status}): ${(await res.text()).slice(0, 300)}${hint}`);
    }
    return method === "GET" ? res.json() : null;
  }

  async function readAll(table) {
    const rows = [];
    for (;;) {
      const page = await call("GET", `${table.name}?select=*&order=${table.key.join(",")}&limit=1000&offset=${rows.length}`);
      if (!page.length) return rows;
      rows.push(...page);
    }
  }

  /** Reads everything. Returns null when the database is still empty. */
  async function load() {
    const [settings, users, items, packs, packItems, choices, complaints, sessions] = await Promise.all(TABLES.map(readAll));
    if (!settings.length) return null;
    const s = settings[0];
    const db = {
      settings: { company: s.company, adminUser: s.admin_user, salt: s.salt, passHash: s.pass_hash, defaultPassword: s.default_password, cutoff: s.cutoff },
      users: users.map((u) => ({ id: u.id, name: u.name, mobile: u.mobile })).sort((a, b) => a.name.localeCompare(b.name)),
      items: items.map((i) => ({ id: i.id, name: i.name, type: i.type })).sort((a, b) => a.name.localeCompare(b.name)),
      packs: packs
        .map((p) => ({
          id: p.id,
          name: p.name,
          itemIds: packItems.filter((x) => x.pack_id === p.id).sort((a, b) => a.sort_order - b.sort_order).map((x) => x.item_id),
          days: p.days
        }))
        .sort(byId),
      complaints: complaints
        .map((c) => ({ id: c.id, itemId: c.item_id, itemName: c.item_name, userId: c.user_id, userName: c.user_name, text: c.text, at: Date.parse(c.created_at), resolved: c.resolved }))
        .sort((a, b) => b.at - a.at || byId(b, a)),
      choices: {},
      sessions: {},
      nextId: Number(s.next_id)
    };
    for (const c of choices) (db.choices[c.date] ??= {})[c.user_id] = c.pack_id ?? false;
    for (const x of sessions) db.sessions[x.token] = { role: x.role, userId: x.user_id, expires: Date.parse(x.expires_at) };
    stored = snapshot(db);
    return db;
  }

  /** Writes what changed since the last load() or sync(). */
  async function sync(db) {
    const next = snapshot(db);

    // New and changed rows, parents first.
    for (const table of TABLES) {
      const known = stored[table.name];
      const changed = [...next[table.name]].filter(([k, json]) => known.get(k) !== json);
      for (const part of chunks(changed, 500)) {
        await call("POST", `${table.name}?on_conflict=${table.key.join(",")}`, part.map(([, json]) => JSON.parse(json)), "resolution=merge-duplicates,return=minimal");
        for (const [k, json] of part) known.set(k, json);
      }
    }

    // Removed rows, children first.
    for (const table of [...TABLES].reverse()) {
      const known = stored[table.name];
      const gone = [...known].filter(([k]) => !next[table.name].has(k));
      for (const part of chunks(gone, 100)) {
        const rows = part.map(([, json]) => JSON.parse(json));
        const [first] = table.key;
        const filter = table.key.length === 1
          ? `${first}=${encodeURIComponent(`in.(${rows.map((r) => quote(r[first])).join(",")})`)}`
          : `or=${encodeURIComponent(`(${rows.map((r) => `and(${table.key.map((k) => `${k}.eq.${quote(r[k])}`).join(",")})`).join(",")})`)}`;
        await call("DELETE", `${table.name}?${filter}`, null, "return=minimal");
        for (const [k] of part) known.delete(k);
      }
    }
  }

  return { load, sync };
}

module.exports = { connect };
