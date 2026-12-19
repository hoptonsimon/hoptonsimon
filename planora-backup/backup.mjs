#!/usr/bin/env node
// Daily full backup of Planora (Base44 app) data to Azure Blob Storage.
//
// Layout in the container:
//   daily/YYYY-MM-DD/entities/<Entity>.ndjson.gz   one JSON record per line
//   daily/YYYY-MM-DD/manifest.json                 written LAST: marks a complete backup
//   monthly/YYYY-MM/...                            first successful backup of each month
//   files/<sha256 of url><ext>                      uploaded files, stored once
//
// Environment:
//   PLANORA_API_KEY                   required: Base44 app API key
//   AZURE_STORAGE_CONNECTION_STRING   or AZURE_STORAGE_CONTAINER_SAS_URL (one is required,
//                                     unless --local <dir> is given)
//   AZURE_STORAGE_CONTAINER           default "planora-backups" (connection string only)
//   PLANORA_BASE_URL                  default https://planora.hoptonanalytics.com
//   PLANORA_APP_ID                    default 697e724486d7ecca653ca5a7
//   RETAIN_DAILY_DAYS                 default 35
//   RETAIN_MONTHLY_MONTHS             default 0 (= keep monthly backups forever)
//   BACKUP_FILES                      default "true": also copy uploaded files
//   SHRINK_ALERT_PCT                  default 20: fail if a table loses more than this %
//
// Exit code is non-zero on any problem, so GitHub emails a failure notice.

import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const BASE = (env.PLANORA_BASE_URL || "https://planora.hoptonanalytics.com").replace(/\/$/, "");
const APP_ID = env.PLANORA_APP_ID || "697e724486d7ecca653ca5a7";
const API = `${BASE}/api/apps/${APP_ID}`;
const API_KEY = env.PLANORA_API_KEY;
const RETAIN_DAILY = Number(env.RETAIN_DAILY_DAYS || 35);
const RETAIN_MONTHLY = Number(env.RETAIN_MONTHLY_MONTHS || 0);
const BACKUP_FILES = (env.BACKUP_FILES || "true") !== "false";
const SHRINK_PCT = Number(env.SHRINK_ALERT_PCT || 20);
const PAGE = 500;
const CONCURRENCY = 4;

const args = process.argv.slice(2);
const localDir = args.includes("--local") ? args[args.indexOf("--local") + 1] : null;

const problems = [];   // anything here makes the run fail (after the backup is saved)
const notes = [];      // informational
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------- storage

async function openStore() {
  if (localDir) {
    const p = (k) => join(localDir, k);
    return {
      async put(key, buf) { mkdirSync(dirname(p(key)), { recursive: true }); writeFileSync(p(key), buf); },
      async get(key) { return existsSync(p(key)) ? readFileSync(p(key)) : null; },
      async exists(key) { return existsSync(p(key)); },
      async list(prefix) {
        const out = []; const walk = (d) => { if (!existsSync(d)) return;
          for (const e of readdirSync(d, { withFileTypes: true })) {
            const f = join(d, e.name); e.isDirectory() ? walk(f) : out.push(f.slice(localDir.length + 1)); } };
        walk(p(prefix)); return out;
      },
      async del(key) { rmSync(p(key), { force: true }); },
    };
  }
  const { BlobServiceClient, ContainerClient } = await import("@azure/storage-blob");
  let container;
  if (env.AZURE_STORAGE_CONTAINER_SAS_URL) {
    container = new ContainerClient(env.AZURE_STORAGE_CONTAINER_SAS_URL);
  } else if (env.AZURE_STORAGE_CONNECTION_STRING) {
    container = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING)
      .getContainerClient(env.AZURE_STORAGE_CONTAINER || "planora-backups");
    await container.createIfNotExists();
  } else {
    throw new Error("Set AZURE_STORAGE_CONNECTION_STRING or AZURE_STORAGE_CONTAINER_SAS_URL (or use --local <dir>).");
  }
  return {
    async put(key, buf, contentType = "application/octet-stream") {
      await container.getBlockBlobClient(key).uploadData(buf, { blobHTTPHeaders: { blobContentType: contentType } });
    },
    async get(key) {
      const b = container.getBlockBlobClient(key);
      if (!(await b.exists())) return null;
      return await b.downloadToBuffer();
    },
    async exists(key) { return container.getBlockBlobClient(key).exists(); },
    async list(prefix) { const out = []; for await (const b of container.listBlobsFlat({ prefix })) out.push(b.name); return out; },
    async del(key) { await container.getBlockBlobClient(key).deleteIfExists(); },
  };
}

// ---------------------------------------------------------------- Planora API

async function call(url, { raw = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { api_key: API_KEY, "Content-Type": "application/json" } });
    } catch (e) {
      if (attempt >= 5) throw e;
      await sleep(2 ** attempt * 1000); continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) { await sleep(2 ** attempt * 1000); continue; }
    if (raw) return res;
    const text = await res.text();
    if (!res.ok) { const err = new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 200)}`); err.status = res.status; throw err; }
    return JSON.parse(text);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dumpEntity(name) {
  const rows = []; const seen = new Set();
  for (let skip = 0; ; ) {
    const page = await call(`${API}/entities/${name}?sort=created_date&limit=${PAGE}&skip=${skip}`);
    if (!Array.isArray(page)) throw new Error(`${name}: unexpected response`);
    if (page.length === 0) break;
    let fresh = 0;
    for (const r of page) { const id = r.id ?? JSON.stringify(r); if (!seen.has(id)) { seen.add(id); rows.push(r); fresh++; } }
    if (fresh === 0) throw new Error(`${name}: paging returned only repeated rows at skip=${skip}`);
    skip += page.length;   // keep going until an empty page: safe even if the server caps page size
  }
  return rows;
}

// Find entity names the web app uses that aren't in entities.json yet (new tables).
async function discoverEntities() {
  try {
    const html = await (await fetch(BASE + "/")).text();
    const main = html.match(/\/assets\/index-[\w-]+\.js/)?.[0];
    if (!main) return [];
    const js = await (await fetch(BASE + main)).text();
    const chunks = [...new Set(js.match(/assets\/[\w.-]+\.js/g) || [])];
    let all = js;
    for (const c of chunks) all += await (await fetch(`${BASE}/${c}`)).text().catch(() => "");
    return [...new Set([...all.matchAll(/entities\.([A-Z]\w+)/g)].map((m) => m[1]))];
  } catch (e) { notes.push(`entity discovery skipped: ${e.message}`); return []; }
}

// ---------------------------------------------------------------- files

const FILE_HOST = new RegExp(env.PLANORA_FILE_HOST_PATTERN || "(^|\\.)(base44\\.(app|com)|supabase\\.co)$", "i");
function collectUrls(v, out) {
  if (typeof v === "string") {
    for (const m of v.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
      try { const u = new URL(m[0]); if (FILE_HOST.test(u.hostname) && !u.pathname.includes("/entities/")) out.add(m[0]); } catch {}
    }
  } else if (Array.isArray(v)) v.forEach((x) => collectUrls(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectUrls(x, out));
}

async function backupFiles(store, urls) {
  const index = {}; const failedUrls = []; let copied = 0, failed = 0;
  const list = [...urls];
  await pool(list, CONCURRENCY, async (url) => {
    const ext = (extname(new URL(url).pathname) || "").slice(0, 10).replace(/[^.\w]/g, "");
    const key = `files/${createHash("sha256").update(url).digest("hex")}${ext}`;
    index[url] = key;
    if (await store.exists(key)) return;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await store.put(key, Buffer.from(await res.arrayBuffer()), res.headers.get("content-type") || undefined);
      copied++;
    } catch (e) { failed++; failedUrls.push({ url, error: e.message }); }   // kept out of logs
  });
  return { index, total: list.length, copied, failed, failedUrls };
}

// ---------------------------------------------------------------- helpers

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function previousManifest(store, today) {
  const keys = (await store.list("daily/")).filter((k) => k.endsWith("/manifest.json") && !k.includes(today)).sort();
  // Compare against the latest *complete* backup, so a drop keeps alerting until it is resolved.
  for (const k of keys.reverse()) {
    const m = JSON.parse((await store.get(k)).toString());
    if (m.complete) return m;
  }
  return null;
}

async function prune(store, prefix, keepFrom) {
  // keepFrom: smallest date-folder name to keep (e.g. "2026-11-14" or "2025-12")
  const keys = await store.list(prefix);
  const old = keys.filter((k) => k.slice(prefix.length).split("/")[0] < keepFrom);
  for (const k of old) await store.del(k);
  if (old.length) log(`pruned ${old.length} old objects under ${prefix}`);
}

// ---------------------------------------------------------------- main

async function main() {
  if (!API_KEY) throw new Error("PLANORA_API_KEY is not set.");
  const started = new Date();
  const today = started.toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const store = await openStore();

  // An invalid key isn't rejected by Base44: it just sees no rows. Listing users needs
  // real credentials, so check that first.
  try { await call(`${API}/entities/User?limit=1`); }
  catch (e) { throw new Error(`API key check failed (listing users): ${e.message}`); }

  const listed = JSON.parse(readFileSync(join(here, "entities.json"), "utf8"));
  const discovered = (await discoverEntities()).filter((n) => !listed.includes(n));
  const names = [...listed, ...discovered];
  log(`backing up ${names.length} tables (${discovered.length} found beyond entities.json)`);

  const tables = {}; const urls = new Set(); const missing = [];
  await pool(names, CONCURRENCY, async (name) => {
    try {
      const rows = await dumpEntity(name);
      const body = gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
      const key = `daily/${today}/entities/${name}.ndjson.gz`;
      await store.put(key, body, "application/gzip");
      tables[name] = { rows: rows.length, bytes: body.length,
        sha256: createHash("sha256").update(body).digest("hex") };
      if (BACKUP_FILES) for (const r of rows) collectUrls(r, urls);
    } catch (e) {
      if (e.status === 404) {
        missing.push(name);
        if (listed.includes(name)) notes.push(`table ${name} no longer exists in Planora; remove it from entities.json`);
      } else problems.push(`${name}: ${e.message}`);
    }
  });
  if (discovered.length) {
    const added = discovered.filter((n) => tables[n]);
    if (added.length) notes.push(`new tables backed up (add to entities.json): ${added.join(", ")}`);
  }

  const totalRows = Object.values(tables).reduce((s, t) => s + t.rows, 0);
  if (totalRows === 0) problems.push("backup contains no rows at all: check the API key's permissions");

  // Compare with the previous backup to catch mass deletions or access problems.
  const prev = await previousManifest(store, today);
  if (prev) {
    for (const [name, t] of Object.entries(prev.tables)) {
      const now = tables[name]?.rows ?? 0;
      if (t.rows >= 10 && now < t.rows * (1 - SHRINK_PCT / 100))
        problems.push(`${name} shrank from ${t.rows} to ${now} rows since ${prev.date}`);
    }
  }

  let files = null;
  if (BACKUP_FILES) {
    files = await backupFiles(store, urls);
    await store.put(`daily/${today}/files-index.json.gz`, gzipSync(JSON.stringify(files.index)), "application/gzip");
    log(`files: ${files.total} referenced, ${files.copied} newly copied, ${files.failed} failed`);
  }

  const manifest = {
    date: today, started: started.toISOString(), finished: new Date().toISOString(),
    source: API, tables, totalRows, missingTables: missing,
    files: files && { referenced: files.total, newlyCopied: files.copied, failed: files.failedUrls },
    problems, notes, complete: problems.length === 0,
  };
  await store.put(`daily/${today}/manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)), "application/json");
  log(`saved daily/${today}: ${Object.keys(tables).length} tables, ${totalRows} rows`);

  // Monthly copy: the first complete backup of each month is kept long-term.
  if (problems.length === 0 && !(await store.exists(`monthly/${month}/manifest.json`))) {
    for (const k of await store.list(`daily/${today}/`)) await store.put(`monthly/${month}/` + k.slice(`daily/${today}/`.length), await store.get(k));
    log(`saved monthly/${month}`);
  }

  // Retention.
  const cutoff = new Date(started); cutoff.setUTCDate(cutoff.getUTCDate() - RETAIN_DAILY);
  if (RETAIN_DAILY > 0 && problems.length === 0) await prune(store, "daily/", cutoff.toISOString().slice(0, 10));
  if (RETAIN_MONTHLY > 0 && problems.length === 0) {
    const m = new Date(Date.UTC(started.getUTCFullYear(), started.getUTCMonth() - RETAIN_MONTHLY, 1));
    await prune(store, "monthly/", m.toISOString().slice(0, 7));
  }

  for (const n of notes) log("note:", n);
  if (problems.length) {
    for (const p of problems) console.error("PROBLEM:", p);
    process.exit(1);
  }
  log("backup OK");
}

// `node backup.mjs --restore-check <dir>` reads a local backup folder back, as a quick integrity test.
if (args[0] === "--restore-check") {
  const dir = args[1]; const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  let bad = 0;
  for (const [name, t] of Object.entries(m.tables)) {
    const buf = readFileSync(join(dir, "entities", `${name}.ndjson.gz`));
    const rows = gunzipSync(buf).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const ok = rows.length === t.rows && createHash("sha256").update(buf).digest("hex") === t.sha256;
    if (!ok) { bad++; console.error(`MISMATCH ${name}`); }
  }
  console.log(bad ? `${bad} tables failed` : `all ${Object.keys(m.tables).length} tables verified (${m.totalRows} rows)`);
  process.exit(bad ? 1 : 0);
} else {
  main().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
}
