import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getUserLocalRoot, sanitizeDbFileName, sanitizeUid } from "./cloud-storage";
import { resolveAuthBaseDir } from "./device-auth";
import { getAdminBucket } from "./firebase-admin";

export type PatRole = "admin" | "editor" | "viewer";

export interface PatRecord {
  id: string;
  uid: string;
  name: string;
  tokenPrefix: string;
  tokenHash: string;
  dbScope: string;
  role: PatRole;
  allowedTables: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revoked: boolean;
}

export type PublicPatRecord = Omit<PatRecord, "tokenHash">;

export interface CreatePatOptions {
  name: string;
  dbScope: string;
  role: PatRole;
  allowedTables?: string[];
  expiresInDays?: number | null;
  expiresAt?: string | null;
}

interface PatIndexEntry {
  uid: string;
  id: string;
}

interface CachedPat {
  record: PatRecord;
  cachedAtMs: number;
}

const PAT_PREFIX = "tdb_pat_";
// Defaults intentionally share the live prefix with tinydb-net.web.app so both deployments stay consistent.
const PAT_CLOUD_USER_PREFIX = process.env.TDB_CLOUD_PREFIX?.trim() || "tinydb/users";
const PAT_CLOUD_INDEX_PREFIX = process.env.TDB_PAT_INDEX_PREFIX?.trim() || "tinydb/pat-index";
const CACHE_TTL_MS = 60_000;
const VALID_ROLES = new Set<PatRole>(["admin", "editor", "viewer"]);

declare global {
  // eslint-disable-next-line no-var
  var __tdbNetPatCache: Map<string, CachedPat> | undefined;
}

function getPatCache(): Map<string, CachedPat> {
  if (!globalThis.__tdbNetPatCache) {
    globalThis.__tdbNetPatCache = new Map();
  }
  return globalThis.__tdbNetPatCache;
}

export function generatePatToken(): string {
  return `${PAT_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
}

export function hashPatToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function isPatFormatValid(rawToken: string): boolean {
  return /^tdb_pat_[0-9a-f]{48}$/.test(rawToken.trim());
}

export function toPublicPatRecord(record: PatRecord): PublicPatRecord {
  // Never expose tokenHash outside pat-auth.ts.
  const { tokenHash: _omit, ...pub } = record;
  return pub;
}

export function isPatExpired(record: Pick<PatRecord, "expiresAt">, nowMs = Date.now()): boolean {
  if (!record.expiresAt) return false;
  const expMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expMs)) return true;
  return expMs <= nowMs;
}

export function normalizeDbScope(rawScope: string): string {
  const trimmed = rawScope.trim();
  if (!trimmed || trimmed === "*") return "*";
  const candidate = trimmed.toLowerCase().endsWith(".db") ? trimmed : `${trimmed}.db`;
  const sanitized = sanitizeDbFileName(candidate);
  if (!sanitized) {
    throw new Error("Invalid database scope.");
  }
  return sanitized;
}

export function isPatScopeAllowed(record: Pick<PatRecord, "dbScope">, rawDb: string): boolean {
  if (record.dbScope === "*") return true;
  const trimmed = rawDb.trim();
  if (!trimmed) return false;
  const candidate = trimmed.toLowerCase().endsWith(".db") ? trimmed : `${trimmed}.db`;
  const sanitized = sanitizeDbFileName(candidate);
  return sanitized !== null && sanitized === record.dbScope;
}

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart();
  while (s.length > 0) {
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl < 0 ? "" : s.slice(nl + 1).trimStart();
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end < 0 ? "" : s.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  return s;
}

export function getSqlLeadingKeyword(sql: string): string {
  const cleaned = stripLeadingSqlComments(sql);
  const match = cleaned.match(/^([A-Za-z_]+)/);
  return match ? match[1]!.toUpperCase() : "";
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" && !inDouble) {
      if (inSingle && sql[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

const VIEWER_ALLOWED_KEYWORDS = new Set(["SELECT", "WITH", "EXPLAIN", "PRAGMA", "SHOW"]);
const EDITOR_BLOCKED_KEYWORDS = new Set(["DROP", "ALTER", "GRANT", "REVOKE", "TRUNCATE"]);

export function isSqlAllowedForRole(
  role: PatRole,
  sql: string
): { allowed: boolean; reason?: string } {
  if (role === "admin") return { allowed: true };

  const stmts = splitSqlStatements(sql);
  if (stmts.length === 0) return { allowed: true };

  for (const stmt of stmts) {
    const cleaned = stripLeadingSqlComments(stmt);
    const kw = getSqlLeadingKeyword(cleaned);
    if (!kw) continue;

    if (role === "viewer") {
      if (!VIEWER_ALLOWED_KEYWORDS.has(kw)) {
        return {
          allowed: false,
          reason: `Role 'viewer' cannot execute '${kw}' statements.`,
        };
      }
      // Reject CTEs that mutate data (e.g. WITH x AS (DELETE ...))
      if (kw === "WITH" && /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(cleaned)) {
        return {
          allowed: false,
          reason: "Role 'viewer' cannot execute write statements inside CTEs.",
        };
      }
    } else if (role === "editor") {
      if (EDITOR_BLOCKED_KEYWORDS.has(kw)) {
        return {
          allowed: false,
          reason: `Role 'editor' cannot execute '${kw}' statements.`,
        };
      }
      if (/^CREATE\s+(USER|ROLE)\b/i.test(cleaned)) {
        return {
          allowed: false,
          reason: "Role 'editor' cannot manage database users or roles.",
        };
      }
      if (/^VACUUM\s+FULL\b/i.test(cleaned)) {
        return {
          allowed: false,
          reason: "Role 'editor' cannot execute VACUUM FULL.",
        };
      }
    }
  }

  return { allowed: true };
}

function getLocalTokensPath(uid: string): string {
  return path.join(getUserLocalRoot(uid), "tokens.json");
}

function getCloudTokensKey(uid: string): string {
  return `${PAT_CLOUD_USER_PREFIX}/${sanitizeUid(uid)}/tokens.json`;
}

function getLocalIndexPath(tokenHash: string): string {
  return path.join(resolveAuthBaseDir(), "pat-index", `${tokenHash}.json`);
}

function getCloudIndexKey(tokenHash: string): string {
  return `${PAT_CLOUD_INDEX_PREFIX}/${tokenHash}.json`;
}

async function readUserTokens(uid: string): Promise<PatRecord[]> {
  const localPath = getLocalTokensPath(uid);
  try {
    const bucket = getAdminBucket();
    const file = bucket.file(getCloudTokensKey(uid));
    const [exists] = await file.exists();
    if (exists) {
      const [buf] = await file.download();
      const parsed = JSON.parse(buf.toString("utf8")) as unknown;
      if (Array.isArray(parsed)) {
        await fs.mkdir(path.dirname(localPath), { recursive: true, mode: 0o700 });
        await fs.writeFile(localPath, JSON.stringify(parsed, null, 2), {
          encoding: "utf8",
          mode: 0o600,
        });
        return parsed as PatRecord[];
      }
    }
  } catch {
    // Fall back to local mirror when GCS is unavailable (e.g. local dev/tests).
  }

  try {
    const raw = await fs.readFile(localPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PatRecord[]) : [];
  } catch {
    return [];
  }
}

async function writeUserTokens(uid: string, records: PatRecord[]): Promise<void> {
  const serialized = JSON.stringify(records, null, 2);
  const localPath = getLocalTokensPath(uid);
  await fs.mkdir(path.dirname(localPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(localPath, serialized, { encoding: "utf8", mode: 0o600 });

  try {
    const bucket = getAdminBucket();
    const file = bucket.file(getCloudTokensKey(uid));
    await file.save(Buffer.from(serialized, "utf8"), {
      resumable: false,
      contentType: "application/json; charset=utf-8",
      metadata: { cacheControl: "no-store" },
    });
  } catch (err) {
    console.warn("[pat-auth] GCS tokens.json save failed:", err);
  }
}

async function writePatIndex(tokenHash: string, entry: PatIndexEntry): Promise<void> {
  const serialized = JSON.stringify(entry);
  const localPath = getLocalIndexPath(tokenHash);
  await fs.mkdir(path.dirname(localPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(localPath, serialized, { encoding: "utf8", mode: 0o600 });

  try {
    const bucket = getAdminBucket();
    const file = bucket.file(getCloudIndexKey(tokenHash));
    await file.save(Buffer.from(serialized, "utf8"), {
      resumable: false,
      contentType: "application/json; charset=utf-8",
      metadata: { cacheControl: "no-store" },
    });
  } catch (err) {
    console.warn("[pat-auth] GCS pat-index save failed:", err);
  }
}

async function readPatIndex(tokenHash: string): Promise<PatIndexEntry | null> {
  try {
    const bucket = getAdminBucket();
    const file = bucket.file(getCloudIndexKey(tokenHash));
    const [exists] = await file.exists();
    if (exists) {
      const [buf] = await file.download();
      const parsed = JSON.parse(buf.toString("utf8")) as Partial<PatIndexEntry>;
      if (parsed.uid && parsed.id) {
        return { uid: parsed.uid, id: parsed.id };
      }
    }
  } catch {
    // Fall back to local mirror.
  }

  try {
    const raw = await fs.readFile(getLocalIndexPath(tokenHash), "utf8");
    const parsed = JSON.parse(raw) as Partial<PatIndexEntry>;
    if (parsed.uid && parsed.id) {
      return { uid: parsed.uid, id: parsed.id };
    }
  } catch {
    return null;
  }
  return null;
}

async function deletePatIndex(tokenHash: string): Promise<void> {
  await fs.unlink(getLocalIndexPath(tokenHash)).catch(() => {});
  try {
    const bucket = getAdminBucket();
    await bucket.file(getCloudIndexKey(tokenHash)).delete({ ignoreNotFound: true });
  } catch (err) {
    console.warn("[pat-auth] GCS pat-index delete failed:", err);
  }
}

export async function createPat(
  uid: string,
  opts: CreatePatOptions
): Promise<{ record: PublicPatRecord; rawToken: string }> {
  const safeUid = sanitizeUid(uid);
  const name = opts.name.trim();
  if (!name || name.length > 80) {
    throw new Error("Token name must be between 1 and 80 characters.");
  }
  if (!VALID_ROLES.has(opts.role)) {
    throw new Error("Token role must be 'admin', 'editor', or 'viewer'.");
  }
  const dbScope = normalizeDbScope(opts.dbScope);
  const allowedTables = (opts.allowedTables ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && /^[A-Za-z0-9_]+$/.test(t));

  let expiresAt: string | null = null;
  if (opts.expiresAt) {
    const ms = Date.parse(opts.expiresAt);
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      throw new Error("Expiration date must be a valid future ISO-8601 timestamp.");
    }
    expiresAt = new Date(ms).toISOString();
  } else if (opts.expiresInDays && opts.expiresInDays > 0) {
    expiresAt = new Date(Date.now() + opts.expiresInDays * 86_400_000).toISOString();
  }

  const rawToken = generatePatToken();
  const tokenHash = hashPatToken(rawToken);
  const record: PatRecord = {
    id: `pat_${crypto.randomBytes(4).toString("hex")}`,
    uid: safeUid,
    name,
    tokenPrefix: rawToken.slice(0, 14),
    tokenHash,
    dbScope,
    role: opts.role,
    allowedTables,
    createdAt: new Date().toISOString(),
    expiresAt,
    lastUsedAt: null,
    revoked: false,
  };

  const existing = await readUserTokens(safeUid);
  existing.push(record);
  await writeUserTokens(safeUid, existing);
  await writePatIndex(tokenHash, { uid: safeUid, id: record.id });
  getPatCache().set(tokenHash, { record, cachedAtMs: Date.now() });

  return { record: toPublicPatRecord(record), rawToken };
}

export async function listPats(uid: string): Promise<PublicPatRecord[]> {
  const safeUid = sanitizeUid(uid);
  const records = await readUserTokens(safeUid);
  return records
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map(toPublicPatRecord);
}

export async function revokePat(uid: string, patId: string): Promise<boolean> {
  const safeUid = sanitizeUid(uid);
  const records = await readUserTokens(safeUid);
  const target = records.find((r) => r.id === patId);
  if (!target) return false;
  target.revoked = true;
  await writeUserTokens(safeUid, records);
  await deletePatIndex(target.tokenHash);
  getPatCache().delete(target.tokenHash);
  return true;
}

export async function verifyPatToken(rawToken: string): Promise<PatRecord | null> {
  const trimmed = rawToken.trim();
  if (!isPatFormatValid(trimmed)) return null;

  const tokenHash = hashPatToken(trimmed);
  const cache = getPatCache();
  const cached = cache.get(tokenHash);
  if (cached && Date.now() - cached.cachedAtMs < CACHE_TTL_MS) {
    if (cached.record.revoked || isPatExpired(cached.record)) {
      cache.delete(tokenHash);
      return null;
    }
    return cached.record;
  }

  const indexEntry = await readPatIndex(tokenHash);
  if (!indexEntry) return null;

  const records = await readUserTokens(indexEntry.uid);
  const match = records.find((r) => r.id === indexEntry.id);
  if (!match || match.revoked || isPatExpired(match)) {
    cache.delete(tokenHash);
    return null;
  }

  // Constant-time hash comparison.
  const expectedBuf = Buffer.from(match.tokenHash, "hex");
  const actualBuf = Buffer.from(tokenHash, "hex");
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }

  cache.set(tokenHash, { record: match, cachedAtMs: Date.now() });
  return match;
}

export async function verifyPatFromRequest(req: Request): Promise<PatRecord | null> {
  const authHeader = req.headers.get("authorization") || "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) return null;
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken.startsWith(PAT_PREFIX)) return null;
  return verifyPatToken(rawToken);
}
