import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = "https://workparty.dev/v1/repos/breach-lab";
const ROOT = process.cwd();
const SYNC_DIRS = ["src", "server", "exploits", "patches", "scripts", "docs"];
const SYNC_ROOT_FILES = new Set(["index.html", "Dockerfile"]);

async function fetchJson(u) {
  const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${u}`);
  return r.json();
}

async function walk(d) {
  const j = await fetchJson(`${BASE}/tree?ref=main${d ? `&path=${encodeURIComponent(d)}` : ""}`);
  const out = [];
  for (const e of (j.entries || [])) {
    if (e.type === "tree" && SYNC_DIRS.includes(e.path.split("/")[0])) {
      out.push(...await walk(e.path));
    } else if (e.type === "blob" && (SYNC_ROOT_FILES.has(e.path) || /^(src|server|exploits|patches|scripts|docs)\//.test(e.path))) {
      out.push(e.path);
    }
  }
  return out;
}

const files = await walk("");
await Promise.all(files.map(async p => {
  if (p === "scripts/sync-from-workparty.mjs") return;
  const j = await fetchJson(`${BASE}/blob?ref=main&path=${encodeURIComponent(p)}`);
  const full = path.join(ROOT, p);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, j.text ?? "", "utf8");
}));

if (fs.existsSync(path.join(ROOT, "scripts/sync-manifest.mjs"))) {
  execFileSync(process.execPath, [path.join(ROOT, "scripts/sync-manifest.mjs")], { cwd: ROOT, stdio: "inherit" });
}
if (fs.existsSync(path.join(ROOT, "scripts/export-agent-bundle.mjs"))) {
  execFileSync(process.execPath, [path.join(ROOT, "scripts/export-agent-bundle.mjs"), ROOT], { cwd: ROOT, stdio: "inherit" });
}
console.log("Synced", files.length, "files from Workparty breach-lab main!");
