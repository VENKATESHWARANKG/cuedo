// Company Meals: a small server with no dependencies.
// Run with:  node server.js   then open http://localhost:4000
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Settings can also be put in a file named .env next to this one (see .env.example).
try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}

const PORT = Number(process.env.PORT) || 4000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const PUBLIC = path.join(__dirname, "public");

// With both Supabase values set, the data is kept in that database; otherwise in data.json.
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim();
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_KEY || "").trim();
if (Boolean(SUPABASE_URL) !== Boolean(SUPABASE_KEY) && require.main === module) {
  console.error("Set both SUPABASE_URL and SUPABASE_SERVICE_KEY, or neither.");
  process.exit(1);
}
const ON_VERCEL = Boolean(process.env.VERCEL); // there the disk is read-only, so the database is required
const database = SUPABASE_URL && SUPABASE_KEY ? require("./supabase").connect(SUPABASE_URL, SUPABASE_KEY) : null;
const SESSION_DAYS = 30;

// ---------- data ----------

/**
 * An id for a new user, item, pack or complaint. Several copies of the server may share one database,
 * so ids are random, not counted; they start with the time, so newer ids sort after older ones.
 */
const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString("hex");

const hashPassword = (password, salt) => crypto.scryptSync(String(password), salt, 32).toString("hex");

function freshData() {
  const salt = crypto.randomBytes(16).toString("hex");
  return {
    settings: {
      company: "My Company",
      adminUser: "admin",
      salt,
      passHash: hashPassword("admin", salt),
      defaultPassword: true, // true until the admin sets their own password
      cutoff: "09:00" // choices for a day close at this time on that day
    },
    users: [], // { id, name, mobile }
    items: [], // { id, name, type: "veg" | "nonveg" }
    packs: [], // { id, name, itemIds, days }  days: the weekdays it is served, 0 = Monday
    complaints: [], // { id, itemId, itemName, userId, userName, text, at, resolved }, newest first
    choices: {}, // "2026-12-14": { "<userId>": "<packId>" | false }  (false = not needed)
    sessions: {}, // token: { role, userId, expires }
    nextId: 1
  };
}

let db;

/** The contents of data.json, or null when there is no such file. */
function readDataFile() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    console.error(`Could not read ${DATA_FILE}: ${err.message}`);
    process.exit(1);
  }
}

/** Brings data saved by an older version up to date. */
function upgrade(data) {
  // Older data kept a menu per date. Turn it into one menu per weekday (the latest date wins).
  if (data.menus) {
    data.weekly = [[], [], [], [], [], [], []];
    for (const date of Object.keys(data.menus).sort()) data.weekly[(new Date(date + "T00:00").getDay() + 6) % 7] = data.menus[date];
    delete data.menus;
  }

  data.items ??= [];
  data.packs ??= [];
  data.complaints ??= [];

  // Older data kept a list of meal names per weekday. Each meal becomes a pack holding one item of the same name.
  if (Array.isArray(data.weekly)) {
    const byName = new Map();
    data.weekly.forEach((meals, day) => {
      for (const name of meals) {
        if (!byName.has(name)) {
          const item = { id: String(data.nextId++), name, type: "veg" };
          data.items.push(item);
          byName.set(name, { id: String(data.nextId++), name, itemIds: [item.id], days: [] });
          data.packs.push(byName.get(name));
        }
        byName.get(name).days.push(day);
      }
    });
    for (const picked of Object.values(data.choices)) {
      for (const [userId, c] of Object.entries(picked)) {
        if (c === false) continue;
        if (byName.has(c)) picked[userId] = byName.get(c).id;
        else delete picked[userId];
      }
    }
    delete data.weekly;
  }
  return data;
}

// With a database, save() only notes that something changed; the change is written before the request is answered.
let unsaved = false;

function save() {
  if (database) return void (unsaved = true);
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

/** Reads the data from the database. An empty database is started from data.json, if there is one. */
async function loadFromDatabase() {
  db = await database.load();
  if (db) return;
  const fromFile = ON_VERCEL ? null : readDataFile();
  db = upgrade(fromFile ?? freshData());
  await database.sync(db);
  console.log(fromFile ? `Copied ${DATA_FILE} into the Supabase database.` : "Started a new Supabase database.");
}

// Requests that use the database take turns, so each one works on the latest data.
let turn = Promise.resolve();
function inTurn(work) {
  const result = turn.then(work);
  turn = result.catch(() => {});
  return result;
}

/**
 * Answers one API request. With a database, the data is read fresh for every request and what
 * the request changed is written back, so several copies of the server can share one database.
 */
function answerApi(req, res, url) {
  if (!database) {
    if (!db) fail(500, "This site has no database yet. Set SUPABASE_URL and SUPABASE_SERVICE_KEY in the project's environment variables, then redeploy.");
    return handleApi(req, res, url);
  }
  return inTurn(async () => {
    await loadFromDatabase().catch((err) => {
      console.error(err.message);
      fail(503, "Could not reach the database. Please try again.");
    });
    unsaved = false;
    const result = await handleApi(req, res, url);
    if (unsaved) {
      await database.sync(db).catch((err) => {
        console.error(err.message);
        fail(503, "Could not save to the database. Please try again.");
      });
    }
    return result;
  });
}

const weekdayOf = (date) => (new Date(date + "T00:00").getDay() + 6) % 7;
const itemById = (id) => db.items.find((i) => i.id === id);

/** The packs served on a date: those with its weekday selected, the same every week. */
function packsFor(date) {
  const day = weekdayOf(date);
  return db.packs.filter((p) => p.days.includes(day));
}

/** A pack as the pages see it. One non-veg item makes the whole pack non-veg. */
function packView(pack) {
  const items = pack.itemIds.map(itemById).filter(Boolean);
  return {
    id: pack.id,
    name: pack.name,
    type: items.some((i) => i.type === "nonveg") ? "nonveg" : "veg",
    itemIds: items.map((i) => i.id),
    items: items.map((i) => i.name),
    days: pack.days
  };
}

// ---------- helpers ----------

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s + "T00:00").getTime());

/** The seven dates (Monday to Sunday) of the week `offset` weeks from this one. */
function weekDates(offset) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + offset * 7);
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(d);
    day.setDate(d.getDate() + i);
    return ymd(day);
  });
}

/** Staff can no longer change their choice: the day has passed, or today's cut-off time has. */
function isLocked(date) {
  const now = new Date();
  const today = ymd(now);
  if (date !== today) return date < today;
  return `${pad(now.getHours())}:${pad(now.getMinutes())}` >= db.settings.cutoff;
}

/** Digits only, without a leading +91 / 91 / 0. Returns "" when it is not a phone number. */
function normaliseMobile(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.length >= 7 && digits.length <= 15 ? digits : "";
}

const cleanName = (value) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** What a person picked for a day: the id of a pack still served that day, false (not needed), or null (no answer). */
function choiceOf(date, userId) {
  const picked = db.choices[date];
  const c = picked && Object.hasOwn(picked, userId) ? picked[userId] : null;
  if (c === false) return false;
  return packsFor(date).some((p) => p.id === c) ? c : null; // null too when their pack is no longer served
}

function sameText(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

// ---------- sessions ----------

function readCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function currentSession(req) {
  const token = readCookie(req, "session");
  const s = token && Object.hasOwn(db.sessions, token) ? db.sessions[token] : null;
  if (!s) return null;
  if (s.expires < Date.now()) {
    delete db.sessions[token];
    return null;
  }
  if (s.role === "user") {
    const user = db.users.find((u) => u.id === s.userId);
    if (!user) return null; // removed from the user list
    return { token, role: "user", userId: user.id, name: user.name };
  }
  return { token, role: "admin", name: "Admin" };
}

function startSession(res, role, userId) {
  const now = Date.now();
  for (const [t, s] of Object.entries(db.sessions)) if (s.expires < now) delete db.sessions[t];
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[token] = { role, userId, expires: now + SESSION_DAYS * 864e5 };
  save();
  res.setHeader("Set-Cookie", `session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`);
}

// Slow down guessing: at most 10 failed logins per address in 10 minutes.
const failedLogins = new Map();
function tooManyFailures(ip) {
  const recent = (failedLogins.get(ip) || []).filter((t) => t > Date.now() - 600e3);
  failedLogins.set(ip, recent);
  return recent.length >= 10;
}

// ---------- API ----------

function me(session) {
  return {
    role: session.role,
    name: session.name,
    company: db.settings.company,
    cutoff: db.settings.cutoff,
    defaultPassword: session.role === "admin" && db.settings.defaultPassword
  };
}

function weekView(session, offset) {
  const days = weekDates(offset).map((date) => {
    const items = packsFor(date).map(packView);
    const day = { date, items, locked: isLocked(date) };
    if (session.role === "user") {
      day.choice = choiceOf(date, session.userId);
    } else {
      day.picks = items.map((pack) => ({ meal: pack.name, names: [] }));
      day.skip = [];
      day.pending = [];
      for (const u of db.users) {
        const c = choiceOf(date, u.id);
        if (c === false) day.skip.push(u.name);
        else if (c === null) day.pending.push(u.name);
        else day.picks[items.findIndex((p) => p.id === c)].names.push(u.name);
      }
    }
    return day;
  });
  return { offset, today: ymd(new Date()), days };
}

/**
 * Who ordered what on one date, or null when no meal was served.
 * Unlike the week view, an answer still counts after its pack was taken off that weekday,
 * so changing the days of a pack does not rewrite past reports.
 */
function reportDay(date) {
  const picked = db.choices[date] || {};
  const packs = new Map(packsFor(date).map((p) => [p.id, { ...packView(p), users: [] }]));
  const skip = [];
  const pending = [];
  for (const u of db.users) {
    const c = Object.hasOwn(picked, u.id) ? picked[u.id] : null;
    if (typeof c === "string" && !packs.has(c)) {
      const pack = db.packs.find((p) => p.id === c);
      if (pack) packs.set(c, { ...packView(pack), users: [] });
    }
    if (c === false) skip.push(u.id);
    else if (packs.has(c)) packs.get(c).users.push(u.id);
    else pending.push(u.id);
  }
  return packs.size ? { date, packs: [...packs.values()], skip, pending } : null;
}

/** Items, packs and complaints. Staff see only their own complaints. */
function catalog(session) {
  const complaints = session.role === "admin" ? db.complaints : db.complaints.filter((c) => c.userId === session.userId);
  return { items: db.items, packs: db.packs.map(packView), complaints };
}

/** Checks a pack sent by the admin. `id` is the pack being changed, if any. */
function readPack(body, id) {
  const name = cleanName(body.name);
  const itemIds = Array.isArray(body.itemIds) ? [...new Set(body.itemIds.map(String))].filter(itemById) : [];
  const days = Array.isArray(body.days) ? [...new Set(body.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
  if (!name) fail(400, "Enter the pack's name.");
  if (db.packs.some((p) => p.id !== id && sameName(p.name, name))) fail(400, "There is already a pack with this name.");
  if (!itemIds.length) fail(400, "Choose at least one item for the pack.");
  return { name, itemIds, days };
}

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const body = ["POST", "PUT"].includes(req.method) ? await readJson(req) : {};

  if (route === "POST /api/login") {
    const ip = req.socket.remoteAddress;
    if (tooManyFailures(ip)) fail(429, "Too many attempts. Try again in a few minutes.");
    const id = String(body.id ?? "").trim();
    if (!id) fail(400, "Enter your mobile number.");

    if (id.toLowerCase() === db.settings.adminUser.toLowerCase()) {
      if (!sameText(hashPassword(body.password ?? "", db.settings.salt), db.settings.passHash)) {
        failedLogins.get(ip).push(Date.now());
        fail(401, "Wrong password.");
      }
      startSession(res, "admin", null);
      return me({ role: "admin", name: "Admin" });
    }

    const mobile = normaliseMobile(id);
    const user = mobile && db.users.find((u) => u.mobile === mobile);
    if (!user) {
      failedLogins.get(ip).push(Date.now());
      fail(401, "This number is not in the user list. Ask your admin to add you.");
    }
    startSession(res, "user", user.id);
    return me({ role: "user", name: user.name });
  }

  const session = currentSession(req);

  if (route === "GET /api/me") return session ? me(session) : { role: null, company: db.settings.company };

  if (route === "POST /api/logout") {
    if (session) {
      delete db.sessions[session.token];
      save();
    }
    res.setHeader("Set-Cookie", "session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    return { ok: true };
  }

  if (!session) fail(401, "Please log in.");

  if (route === "GET /api/week") {
    const offset = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
    if (!Number.isInteger(offset) || Math.abs(offset) > 520) fail(400, "Unknown week.");
    return weekView(session, offset);
  }

  if (route === "PUT /api/choice") {
    if (session.role !== "user") fail(403, "Only staff choose meals.");
    // body.meal is the id of the pack they want, or false for "not needed".
    if (!isDate(body.date) || (body.meal !== false && typeof body.meal !== "string")) fail(400, "Unknown day.");
    const packs = packsFor(body.date);
    if (!packs.length) fail(400, "No meal is planned for this day.");
    if (isLocked(body.date)) fail(400, "Choices for this day are closed.");
    if (body.meal !== false && !packs.some((p) => p.id === body.meal)) fail(400, "This pack is no longer on the list. Reload the page.");
    (db.choices[body.date] ??= {})[session.userId] = body.meal;
    save();
    return { ok: true };
  }

  if (route === "GET /api/catalog") return catalog(session);

  if (route === "POST /api/complaints") {
    if (session.role !== "user") fail(403, "Only staff raise complaints.");
    const item = itemById(String(body.itemId ?? ""));
    const text = String(body.text ?? "").trim().slice(0, 500);
    if (!item) fail(400, "This item is no longer on the list. Reload the page.");
    if (!text) fail(400, "Write what was wrong.");
    db.complaints.unshift({ id: newId(), itemId: item.id, itemName: item.name, userId: session.userId, userName: session.name, text, at: Date.now(), resolved: false });
    save();
    return catalog(session);
  }

  // ----- everything below is for the admin -----
  if (session.role !== "admin") fail(403, "Only the admin can do this.");

  if (route === "POST /api/items" || route === "PUT /api/items") {
    const type = body.type === "nonveg" ? "nonveg" : body.type === "veg" ? "veg" : null;
    if (!type) fail(400, "Choose veg or non-veg.");
    if (req.method === "PUT") {
      const item = itemById(String(body.id ?? ""));
      if (!item) fail(400, "This item is no longer on the list. Reload the page.");
      item.type = type;
    } else {
      const name = cleanName(body.name);
      if (!name) fail(400, "Enter the item's name.");
      if (db.items.some((i) => sameName(i.name, name))) fail(400, "This item is already in the list.");
      db.items.push({ id: newId(), name, type });
      db.items.sort((a, b) => a.name.localeCompare(b.name));
    }
    save();
    return catalog(session);
  }

  if (route === "DELETE /api/items") {
    const id = url.searchParams.get("id");
    db.items = db.items.filter((i) => i.id !== id);
    for (const pack of db.packs) pack.itemIds = pack.itemIds.filter((x) => x !== id);
    save();
    return catalog(session);
  }

  if (route === "POST /api/packs") {
    db.packs.push({ id: newId(), ...readPack(body) });
    save();
    return catalog(session);
  }

  if (route === "PUT /api/packs") {
    const pack = db.packs.find((p) => p.id === String(body.id ?? ""));
    if (!pack) fail(400, "This pack is no longer on the list. Reload the page.");
    Object.assign(pack, readPack(body, pack.id));
    save();
    return catalog(session);
  }

  if (route === "DELETE /api/packs") {
    const id = url.searchParams.get("id");
    db.packs = db.packs.filter((p) => p.id !== id);
    save();
    return catalog(session);
  }

  if (route === "PUT /api/complaints") {
    const complaint = db.complaints.find((c) => c.id === String(body.id ?? ""));
    if (!complaint) fail(400, "This complaint is no longer on the list. Reload the page.");
    complaint.resolved = body.resolved === true;
    save();
    return catalog(session);
  }

  if (route === "GET /api/report") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!isDate(from) || !isDate(to) || from > to) fail(400, "Choose a start date and an end date, the start first.");
    if (new Date(to + "T00:00") - new Date(from + "T00:00") > 366 * 864e5) fail(400, "Choose a period of one year or less.");
    const days = [];
    for (const d = new Date(from + "T00:00"); ymd(d) <= to; d.setDate(d.getDate() + 1)) {
      const day = reportDay(ymd(d));
      if (day) days.push(day);
    }
    return { from, to, today: ymd(new Date()), users: db.users.map((u) => ({ id: u.id, name: u.name })), days };
  }

  if (route === "GET /api/users") return { users: db.users };

  if (route === "POST /api/users") {
    const name = String(body.name ?? "").trim().slice(0, 60);
    const mobile = normaliseMobile(body.mobile);
    if (!name) fail(400, "Enter the person's name.");
    if (!mobile) fail(400, "Enter a valid mobile number.");
    if (db.users.some((u) => u.mobile === mobile)) fail(400, "This mobile number is already in the list.");
    db.users.push({ id: newId(), name, mobile });
    db.users.sort((a, b) => a.name.localeCompare(b.name));
    save();
    return { users: db.users };
  }

  if (route === "DELETE /api/users") {
    const id = url.searchParams.get("id");
    db.users = db.users.filter((u) => u.id !== id);
    for (const day of Object.values(db.choices)) delete day[id];
    save();
    return { users: db.users };
  }

  if (route === "GET /api/settings") {
    return { company: db.settings.company, adminUser: db.settings.adminUser, cutoff: db.settings.cutoff };
  }

  if (route === "PUT /api/settings") {
    const company = String(body.company ?? "").trim().slice(0, 60);
    const adminUser = String(body.adminUser ?? "").trim().slice(0, 30);
    const cutoff = String(body.cutoff ?? "");
    const password = String(body.password ?? "");
    if (!company) fail(400, "Enter the company name.");
    if (!/^[A-Za-z][A-Za-z0-9._-]{2,}$/.test(adminUser)) fail(400, "Admin user name: at least 3 letters or digits, starting with a letter.");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(cutoff)) fail(400, "Enter the closing time.");
    if (password && password.length < 6) fail(400, "The new password needs at least 6 characters.");
    Object.assign(db.settings, { company, adminUser, cutoff });
    if (password) {
      db.settings.salt = crypto.randomBytes(16).toString("hex");
      db.settings.passHash = hashPassword(password, db.settings.salt);
      db.settings.defaultPassword = false;
      // Sign out every other admin session.
      for (const [t, s] of Object.entries(db.sessions)) if (s.role === "admin" && t !== session.token) delete db.sessions[t];
    }
    save();
    return me(session);
  }

  fail(404, "Not found.");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 100_000) {
        reject(new HttpError(413, "Too much data."));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        resolve(value && typeof value === "object" ? value : {});
      } catch {
        reject(new HttpError(400, "Bad request."));
      }
    });
    req.on("error", reject);
  });
}

// ---------- static files ----------

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

function serveFile(res, pathname) {
  const file = path.normalize(path.join(PUBLIC, pathname === "/" ? "index.html" : pathname));
  if (!file.startsWith(PUBLIC + path.sep)) return void res.writeHead(403).end();
  fs.readFile(file, (err, content) => {
    if (err) return void res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(content);
  });
}

/** Answers one request: a file from public/, or the API. */
async function handler(req, res) {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
    url.pathname = decodeURIComponent(url.pathname);
  } catch {
    return void res.writeHead(400).end();
  }
  // On Vercel, vercel.json sends /api/<name> here and passes <name> along.
  if (url.searchParams.has("__path")) url.pathname = "/api/" + url.searchParams.get("__path");
  if (!url.pathname.startsWith("/api/")) return serveFile(res, url.pathname);
  try {
    const result = await answerApi(req, res, url);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    res.writeHead(err.status || 500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof HttpError ? err.message : "Something went wrong." }));
  }
}

async function start() {
  if (database) await loadFromDatabase(); // fail now, not on the first request, if the database is not set up
  else {
    db = upgrade(readDataFile() ?? freshData());
    save();
  }
  http.createServer(handler).listen(PORT, () => console.log(`Company Meals is running at http://localhost:${PORT} (data in ${database ? "Supabase" : DATA_FILE})`));
}

// Run directly (node server.js), this is a server. On Vercel, api/index.js hands each request to handler().
if (require.main === module) {
  start().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = handler;
