// Audits translation keys used in src/ against the locale files.
//
// A key is RAW when it is missing from the English namespace file AND the call
// has no fallback argument; i18next then renders the key string itself.
// A key with a fallback renders English text (acceptable, but reported).
//
// Usage: node scripts/i18n-audit.mjs [--json]
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SRC = path.join(ROOT, "src");
const LOCALES = path.join(SRC, "i18n", "locales");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "__tests__" || e.name === "node_modules") continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

function flatten(obj, prefix = "", out = new Set()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out.add(key);
  }
  return out;
}

function loadNamespaces(lang) {
  const dir = path.join(LOCALES, lang);
  const res = {};
  if (!fs.existsSync(dir)) return res;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    res[f.replace(/\.json$/, "")] = flatten(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  }
  return res;
}

const en = loadNamespaces("en");
const hiNs = loadNamespaces("hi");
const findings = { raw: [], fallback: [], dynamic: 0, checked: 0 };

const tCall = /(?<![\w.])t\(\s*(["'`])([^"'`]+)\1\s*(,\s*(?:\{[^)]*?\}|["'`][^"'`]*["'`]))?/g;

for (const file of walk(SRC)) {
  const text = fs.readFileSync(file, "utf8");
  const rel = path.relative(ROOT, file);
  // Namespace per call = the nearest useTranslation(...) above it in the same file.
  const hooks = [
    ...[...text.matchAll(/useTranslation\(\s*(\[[^\]]*\]|["'][^"']+["'])/g)].map((h) => ({
      index: h.index,
      ns: h[1].replace(/[\[\]"' ]/g, "").split(",")[0],
    })),
    // Helpers that receive a typed translator, e.g. `t: TFunction<"files">`.
    ...[...text.matchAll(/TFunction<\s*["']([^"']+)["']/g)].map((h) => ({ index: h.index, ns: h[1] })),
  ].sort((a, b) => a.index - b.index);
  for (const m of text.matchAll(tCall)) {
    const hook = [...hooks].reverse().find((h) => h.index < m.index);
    const defaultNs = hook ? hook.ns : "common";
    const raw = m[2];
    if (raw.includes("${")) {
      findings.dynamic++;
      continue;
    }
    let ns = defaultNs;
    let key = raw;
    if (raw.includes(":")) [ns, key] = raw.split(/:(.+)/);
    // A fallback is a second string argument or a defaultValue option right after the key.
    const keyEnd = m.index + m[0].indexOf(m[2]) + m[2].length + 1; // just past the closing quote
    const after = text.slice(keyEnd, keyEnd + 400);
    const fb = after.match(/^\s*,\s*(?:\{[\s\S]*?defaultValue\s*:\s*(["'`])([^"'`$]*)\1|(["'`])([^"'`$]*)\3)/);
    const hasFallback = Boolean(fb);
    const fallbackText = fb ? (fb[2] ?? fb[4]) : undefined;
    findings.checked++;
    const enKeys = en[ns];
    // i18next resolves plurals: `key` is satisfied by `key_one` / `key_other` / etc.
    const PLURAL = ["_zero", "_one", "_two", "_few", "_many", "_other"];
    const present = enKeys && (enKeys.has(key) || PLURAL.some((x) => enKeys.has(key + x)));
    if (!present) {
      const entry = { file: rel, ns, key, fallbackText, line: text.slice(0, m.index).split("\n").length };
      (hasFallback ? findings.fallback : findings.raw).push(entry);
    }
  }
}

// Hindi coverage for the namespaces the HF zone and Settings use.
const hiMissing = {};
for (const ns of ["huggingface", "github", "settings", "drive", "common"]) {
  if (!en[ns]) continue;
  hiMissing[ns] = [...en[ns]].filter((k) => !hiNs[ns]?.has(k)).length;
}
findings.hiMissingByNamespace = hiMissing;

if (process.argv.includes("--write-en")) {
  // Adds fallback-only keys to the English locale files. Existing keys are never changed.
  const byNs = {};
  for (const f of findings.fallback) {
    if (!f.fallbackText) continue;
    (byNs[f.ns] ??= []).push(f);
  }
  let added = 0;
  for (const [ns, items] of Object.entries(byNs)) {
    const file = path.join(LOCALES, "en", `${ns}.json`);
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const it of items) {
      const parts = it.key.split(".");
      let node = json;
      let ok = true;
      for (let i = 0; i < parts.length - 1; i++) {
        if (node[parts[i]] === undefined) node[parts[i]] = {};
        if (typeof node[parts[i]] !== "object") { ok = false; break; }
        node = node[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      if (!ok || node[leaf] !== undefined) continue;
      node[leaf] = it.fallbackText;
      added++;
    }
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
  }
  console.log(`added ${added} English keys from code fallbacks`);
  process.exit(0);
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(findings, null, 2));
} else {
  console.log(`checked ${findings.checked} literal t() calls; ${findings.dynamic} dynamic keys skipped`);
  console.log(`RAW (renders the key string): ${findings.raw.length}`);
  for (const f of findings.raw) console.log(`  ${f.file}:${f.line}  ${f.ns}:${f.key}`);
  console.log(`English fallback only (no en key, has fallback text): ${findings.fallback.length}`);
  console.log("Hindi keys missing vs English, per namespace:", JSON.stringify(hiMissing));
}
process.exitCode = findings.raw.length > 0 ? 1 : 0;
