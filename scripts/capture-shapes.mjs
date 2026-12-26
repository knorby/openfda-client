// Captures a structural "shape" snapshot of every live openFDA endpoint and
// compares it to the committed snapshots in tests/shapes/.
//
// The shape of a record is its skeleton with no values:
//   - objects  → { key: shape } with sorted keys
//   - arrays   → [shape of the merged union of all elements]
//   - scalars  → "string" | "number" | "boolean" | "null"
//
// openFDA publishes no machine-readable field schemas, so committed shape
// snapshots are the drift tripwire: when the API grows, loses, or retypes a
// field, a regenerated capture differs from the committed snapshot and
// `--check` fails — signaling that the typed models (or registry) need
// review. Snapshots also document the ~20 endpoints that have no
// hand-written models yet. A field absent from a sample is only a candidate
// removal: candidate removals are confirmed with `_exists_` searches before
// being reported or written.
//
// Usage:
//   node scripts/capture-shapes.mjs             # rewrite tests/shapes/*.json
//   node scripts/capture-shapes.mjs --check     # 2 drift, 1 probe failure
//
// Environment:
//   OPENFDA_API_KEY — optional; raised rate limits. Base samples use 5
//   records per endpoint; candidate-removal existence checks use 300ms spacing.
//
// No extra script dependencies; run with the repo's Node 24 toolchain
// (the registry is imported directly from TypeScript).
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { ALL_PATHS } from "../src/endpoints.ts";
import { sortJson } from "./sort-json.ts";

const require = createRequire(import.meta.url);
const execFileP = promisify(execFile);

const BASE_URL = "https://api.fda.gov";
const SHAPES_DIR = resolve(import.meta.dirname, "../tests/shapes");
const PROBE_SPACING_MS = Number(process.env.OPENFDA_PROBE_SPACING_MS ?? 300);
const RECORDS_PER_ENDPOINT = 5;
const API_KEY = process.env.OPENFDA_API_KEY || "";
const CHECK_ONLY = process.argv.includes("--check");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Structural shape of a value: skeleton only, no data. */
function shapeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return [shapeOfRecord(value)];
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = shapeOf(value[key]);
    }
    return out;
  }
  return typeof value;
}

/** Shape of an array: the merged union of every element's shape. */
function shapeOfRecord(array) {
  let merged;
  for (const element of array) {
    const s = shapeOf(element);
    merged = merged === undefined ? s : mergeShapes(merged, s);
  }
  return merged ?? "null";
}

/**
 * Merges two shapes: object keys unite (union of possible fields), nested
 * arrays merge, differing scalars widen to "mixed" (objects beat scalars).
 */
function mergeShapes(a, b) {
  if (a === b) return a;
  if (a === "null") return b;
  if (b === "null") return a;
  const bothObjects = typeof a === "object" && typeof b === "object";
  if (bothObjects && !Array.isArray(a) && !Array.isArray(b)) {
    const out = { ...a };
    for (const [key, bShape] of Object.entries(b)) {
      out[key] = key in a ? mergeShapes(a[key], bShape) : bShape;
    }
    return out;
  }
  const bothArrays = Array.isArray(a) && Array.isArray(b);
  if (bothArrays) {
    return [mergeShapes(a[0], b[0])];
  }
  // Incompatible kinds: prefer the object shape (more informative).
  const objectSide = [a, b].find(
    (s) => typeof s === "object" && !Array.isArray(s),
  );
  return objectSide ?? "mixed";
}

async function fetchRecords(path) {
  const url = `${BASE_URL}/${path}.json?limit=${RECORDS_PER_ENDPOINT}${
    API_KEY ? `&api_key=${encodeURIComponent(API_KEY)}` : ""
  }`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON (empty dataset 404, gateway error) — reported by caller.
  }
  return { res, json };
}

class CaptureProbeError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

class VerificationError extends Error {}

/** Confirms a snapshot field still exists in at least one live record. */
async function verifyFieldExists(endpointPath, fieldPath) {
  await sleep(PROBE_SPACING_MS);
  const url = new URL(`${BASE_URL}/${endpointPath}.json`);
  url.searchParams.set("search", `_exists_:${fieldPath}`);
  url.searchParams.set("limit", "1");
  if (API_KEY) url.searchParams.set("api_key", API_KEY);

  const res = await fetch(`${url}`, { headers: { Accept: "application/json" } });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Reported as an inconclusive verification below.
  }

  if (res.status === 404 && json?.error?.code === "NOT_FOUND") return false;
  if (!res.ok) {
    throw new VerificationError(
      `capture-shapes: existence check for ${endpointPath} field "${fieldPath}" failed (HTTP ${res.status})`,
    );
  }

  const total = Number(
    json?.meta?.results?.total ?? json?.results?.length,
  );
  if (!Number.isFinite(total)) {
    throw new VerificationError(
      `capture-shapes: existence check for ${endpointPath} field "${fieldPath}" returned no total`,
    );
  }
  return total > 0;
}

/**
 * Keeps fields proven to exist and drops only existence-verified removals,
 * preserving sampled additions and widening types only for non-null values.
 */
async function reconcileShape(endpointPath, snapshot, live, fieldPath = "") {
  if (
    snapshot !== null &&
    live !== null &&
    typeof snapshot === "object" &&
    typeof live === "object" &&
    !Array.isArray(snapshot) &&
    !Array.isArray(live)
  ) {
    const out = { ...live };
    for (const key of Object.keys(snapshot)) {
      const nextFieldPath = fieldPath ? `${fieldPath}.${key}` : key;
      if (!(key in live)) {
        if (await verifyFieldExists(endpointPath, nextFieldPath)) {
          out[key] = snapshot[key];
        }
      } else {
        out[key] = await reconcileShape(
          endpointPath,
          snapshot[key],
          live[key],
          nextFieldPath,
        );
      }
    }
    return out;
  }
  if (Array.isArray(snapshot) && Array.isArray(live)) {
    return [await reconcileShape(endpointPath, snapshot[0], live[0], fieldPath)];
  }
  return mergeShapes(snapshot, live);
}

/** Captures one endpoint, failing when a probe cannot establish its shape. */
async function captureEndpoint(path) {
  await sleep(PROBE_SPACING_MS);
  const { res, json } = await fetchRecords(path);
  if (!res.ok) {
    throw new CaptureProbeError(
      `capture-shapes: ${path} returned HTTP ${res.status}`,
      res.status,
    );
  }
  const records = json?.results;
  if (!Array.isArray(records) || records.length === 0) {
    throw new CaptureProbeError(
      `capture-shapes: ${path} returned no records (HTTP ${res.status})`,
      res.status,
    );
  }
  return shapeOfRecord(records);
}

/**
 * Reformats tests/shapes with the repo's Biome so regenerated snapshots
 * match `npm run lint` exactly (Biome owns JSON formatting here — e.g. it
 * collapses single-element arrays, which JSON.stringify never does).
 */
async function formatShapes() {
  try {
    const bin = require.resolve("@biomejs/biome/bin/biome");
    await execFileP(process.execPath, [bin, "format", "--write", SHAPES_DIR]);
  } catch (error) {
    console.warn(
      `capture-shapes: could not run Biome (${error instanceof Error ? error.message : error}) — run \`npx biome format --write tests/shapes\` before committing`,
    );
  }
}

/** Flattens a shape into "path: kind" leaf strings for diffing. */
function flattenShape(shape, prefix = "") {
  if (typeof shape === "string") return [`${prefix || "<root>"}: ${shape}`];
  if (Array.isArray(shape)) {
    return flattenShape(shape[0], `${prefix}[]`);
  }
  const leaves = [];
  for (const [key, child] of Object.entries(shape)) {
    leaves.push(...flattenShape(child, prefix ? `${prefix}.${key}` : key));
  }
  return leaves;
}

// ── main ──────────────────────────────────────────────────────────────────
await mkdir(SHAPES_DIR, { recursive: true });
const committed = new Map();
for (const file of await readdir(SHAPES_DIR)) {
  if (!file.endsWith(".json")) continue;
  const path = file.replace(/\.json$/, "").replace(".", "/");
  committed.set(path, JSON.parse(await readFile(resolve(SHAPES_DIR, file), "utf8")));
}

const shapes = new Map();
const unavailable = [];
for (const path of ALL_PATHS) {
  try {
    const live = await captureEndpoint(path);
    const snapshot = committed.get(path);
    shapes.set(
      path,
      snapshot === undefined
        ? live
        : await reconcileShape(path, snapshot, live),
    );
  } catch (error) {
    if (error instanceof CaptureProbeError && error.status === 404) {
      // A registered 404 can mean a removed route or an empty dataset. Either
      // needs human review; it must not hide other drift or block a drift PR.
      unavailable.push(path);
      console.error(`capture-shapes: ${path} returned HTTP 404; marking endpoint drift`);
      continue;
    }
    if (error instanceof VerificationError) {
      console.error(error.message);
    } else {
      console.error(`capture-shapes: probe for ${path} failed or returned no records`);
    }
    process.exit(1);
  }
}

if (!CHECK_ONLY) {
  await mkdir(SHAPES_DIR, { recursive: true });
  for (const [path, shape] of shapes) {
    const file = resolve(SHAPES_DIR, `${path.replace("/", ".")}.json`);
    await writeFile(file, `${JSON.stringify(sortJson(shape), null, 2)}\n`);
  }
  await formatShapes();
  console.log(
    `capture-shapes: wrote ${shapes.size} snapshot(s) to tests/shapes/`,
  );
  process.exit(0);
}

// ── --check: diff regenerated shapes against committed snapshots ─────────
const drifted = [...unavailable];
const lines = unavailable.map(
  (path) => `${path}: HTTP 404 (removed endpoint or empty dataset; review required)`,
);
for (const path of ALL_PATHS) {
  if (!shapes.has(path)) continue;
  const live = shapes.get(path);
  const snapshot = committed.get(path);
  if (snapshot === undefined) {
    drifted.push(path);
    lines.push(`${path}: no committed snapshot (new endpoint?)`);
    continue;
  }
  const before = new Set(flattenShape(snapshot));
  const after = new Set(flattenShape(live));
  const added = [...after].filter((l) => !before.has(l));
  const removed = [...before].filter((l) => !after.has(l));
  if (added.length > 0 || removed.length > 0) {
    drifted.push(path);
    if (added.length > 0) {
      lines.push(`${path}: fields ADDED (types may be stale):\n  ${added.join("\n  ")}`);
    }
    if (removed.length > 0) {
      lines.push(`${path}: fields REMOVED (confirmed by existence check):\n  ${removed.join("\n  ")}`);
    }
  }
}

if (drifted.length > 0) {
  console.error(`capture-shapes --check: DRIFT DETECTED in ${drifted.length} endpoint(s):\n`);
  console.error(lines.join("\n"));
  process.exit(2);
}
console.log(
  `capture-shapes --check: no drift across ${shapes.size} captured endpoint(s)`,
);
