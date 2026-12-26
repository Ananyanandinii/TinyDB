# TinyDB — Current Execution Specification: Phase 9.5 (Remote Cloud Access & Developer Ecosystem)

> **Strict Agent Contract:** This document is the **authoritative, step-by-step execution specification** for **Phase 9.5: Remote Cloud Workflow & Ecosystem** — enabling developers to connect to cloud-hosted TinyDB `.db` files from:
> 1. **HTTPS / Streaming API** authenticated via scoped **Personal Access Tokens (PATs)** in `tdb-net`
> 2. **Local CLI** (`tinydb login`, `tinydb connect <cloud-db>`, and `tinydb proxy <cloud-db> --listen 5433`)
> 3. **Python** via a pure-Python **PEP 249 (DB-API 2.0)** package (`sdk/python/tinydb-client`)
> 4. **DBeaver, DataGrip, `psql`, and `psycopg`** via minimal `pg_catalog.*` / `information_schema.*` compatibility in `PgWireServer.java` (and `tinydb proxy`)
>
> **Mandatory Execution Rules (Read Carefully Before Editing Anything):**
> 1. **Execute strictly in order:** `9.5.1 → 9.5.2 → 9.5.3 → 9.5.4`. Do **not** skip ahead or merge sub-tasks before the current sub-task's verification gate passes 100%.
> 2. **Zero warnings & zero regressions:**
>    - C++23 (`cmake --build build/release -j 8 && ctest --test-dir build/release --output-on-failure`) must compile cleanly with `-Wall -Wextra -Wpedantic -Wconversion -Wshadow` and pass 100% of tests.
>    - Java 25 (`mvn -B -f tinydb-net/pom.xml test`) must pass 100% of tests.
>    - Next.js 15 (`./tdb-net/node_modules/.bin/tsc -p tdb-net/tsconfig.json --noEmit`) must have **0 errors**.
>    - Python (`python3 -m unittest discover -s sdk/python/tinydb-client/tests`) must pass 100% of tests.
> 3. **Do NOT break C ABI v5 (`TINYDB_ABI_VERSION = 5`)** or existing `.db`/`.wal` formats (`TDB1` v1/v2, `TDB3`/`TDB4`, `TDBE`/`TWE1`).
> 4. **Zero new external C++ runtime dependencies:** Do not add libcurl, OpenSSL, Boost, or third-party libraries to `tinydb_core`. Keep `tinydb` zero-dependency (use POSIX/Win32 sockets for local TCP and OS `curl` subprocess via pipe for HTTPS calls in the CLI client if needed).
> 5. **No UI version tags:** Do **not** add `v1.0`, `ABI v5`, or any version badge to `tdb-net` UI components.
> 6. **Security invariant:** Never store plaintext PATs on disk or in GCS—store only SHA-256 hashes (`crypto.createHash("sha256")`) and show the raw token **once** on creation. Enforce `resolveScopedUserDbPath(uid, db)` and RBAC on every remote request.
> 7. **Update the Completion Table:** Fill in the Phase 9.5 Progress & Verification Table at the bottom of this file as each sub-task's gate passes.

---

## Baseline (Post-Phase 9, Commit `2d02073`, Cloud Run `tinydb-studio-00027-zqt`)

- **C++23 (`build/release`):** 99/99 tests passing (`TINYDB_ABI_VERSION = 5`)
- **Java 25 (`tinydb-net`):** 33/33 tests passing
- **Next.js 15 (`tdb-net`):** 0 TypeScript errors (live at `https://tinydb-net.web.app`)
- **Key Existing Building Blocks to Reuse (Do NOT Reinvent):**
  - `tdb-net/src/lib/session-pool.ts`: `sendOnSession`, `checkpointSessionById`, `resolveServerTarget`, `openTcpSocket`, pooled `PooledSession` (TTL 15 min, max 512).
  - `tdb-net/src/lib/cloud-storage.ts`: `sanitizeUid`, `resolveScopedUserDbPath`, `isPathInsideUserDbDir`, `downloadUserMasterAuthFromCloud`, `scheduleDebouncedDbCloudSync`, GCS prefix `tinydb/users/<uid>/dbs/<fileName>`.
  - `tdb-net/src/lib/firebase-admin.ts`: `verifyGoogleSessionFromRequest`, `getAdminBucket`.
  - `tdb-net/src/lib/tinydb-wire.ts`: `buildQueryFrame`, `buildPrepareStmtFrame`, `buildQueryStreamFrame`, `buildOpenDbFrame`, `buildAuthFrame`, `buildSchemaInfoFrame`, `buildDbUserSwitchFrame`, `buildPingFrame`, plus `WireCell` / all 11 `WireDataType`s.
  - `tinydb-net/tinydb-server/src/main/java/io/tinydb/server/pg/PgWireServer.java`: Existing PostgreSQL Wire v3 server (`Startup`, `SSLRequest`, `SimpleQuery`, `ExtendedQuery`, `Terminate`).
  - `main.cpp`: Existing CLI REPL + `tinydb serve` subcommand dispatch at `int main(int argc, char* argv[])` (around line 1917).

---

# PHASE 9.5: Remote Cloud Access & Developer Ecosystem

---

## Sub-Task 9.5.1: Personal Access Tokens (PATs) + SQL-over-HTTPS API in `tdb-net`

### Why
Cloud Run only accepts HTTP/HTTPS/WebSocket traffic on port 443 (no raw TCP `:9090` or `:5432`). Adding scoped Personal Access Tokens (PATs) and a clean SQL-over-HTTPS API in `tdb-net` unlocks remote CLI, Python, and local proxy access while reusing `session-pool.ts`, Firebase Auth, GCS `.db` sync, and `__tinydb_users` RBAC.

### Step 9.5.1a — Scoped PAT Store (`tdb-net/src/lib/pat-auth.ts`)
- **Create:** `tdb-net/src/lib/pat-auth.ts`
- **Exact Requirements:**
  - Token format: `tdb_pat_<48 hex chars>` generated via `crypto.randomBytes(24).toString("hex")`.
  - Metadata record (`PatRecord`):
    ```ts
    export interface PatRecord {
      id: string;               // short stable id, e.g. "pat_" + 8 hex chars
      uid: string;              // Firebase user UID (owner)
      name: string;             // user label, e.g. "MacBook CLI", "Python API"
      tokenPrefix: string;      // first 14 chars for display, e.g. "tdb_pat_a1b2c3"
      tokenHash: string;        // sha256 hex of full token
      dbScope: string;          // specific sanitized filename e.g. "app.db" OR "*" for all user DBs
      role: "admin" | "editor" | "viewer";
      allowedTables: string[];  // optional table allowlist (empty = all tables)
      createdAt: string;        // ISO-8601
      expiresAt: string | null; // ISO-8601 or null for no expiry
      lastUsedAt: string | null;
      revoked: boolean;
    }
    ```
  - Storage: Persist per-user token list JSON in GCS at `tinydb/users/<uid>/tokens.json` (and local mirror under `getUserLocalRoot(uid)/tokens.json`, mode `0600`) **plus** a lightweight hash index map in GCS `tinydb/pat-index/<tokenHash>.json` containing `{ uid, id }` so `verifyPatToken(rawToken)` resolves the owner UID in `O(1)` without scanning all users! Cache verified records in memory for 60s (invalidate immediately on revoke).
  - Export functions:
    - `createPat(uid, opts)` → returns `{ record, rawToken }` (raw token returned **once**).
    - `listPats(uid)` → returns `PatRecord[]` (never returns `tokenHash` to UI).
    - `revokePat(uid, patId)` → marks revoked + deletes `pat-index/<hash>.json` + invalidates cache.
    - `verifyPatFromRequest(req)` → reads `Authorization: Bearer tdb_pat_...`, verifies hash, checks `!revoked` and `!expired`, returns `PatRecord | null`.

### Step 9.5.1b — PAT Management API & Settings UI
- **Create:** `tdb-net/src/app/api/tokens/route.ts` (`GET` list, `POST` create) and `tdb-net/src/app/api/tokens/[id]/route.ts` (`DELETE` revoke).
  - All routes require an authenticated Google session (`verifyGoogleSessionFromRequest(req)`); reject unauthenticated requests with `401`.
- **Update:** `tdb-net/src/components/SettingsShell.tsx` (add `"API Tokens"` nav item pointing to `/settings/tokens`) and **create** `tdb-net/src/app/settings/tokens/page.tsx`:
  - Form to create a token (name, DB scope dropdown populated from user's DBs + `"All databases (*)"`, role `admin`/`editor`/`viewer`, optional expiry `7d`/`30d`/`90d`/`Never`).
  - One-time copyable banner showing the newly created `tdb_pat_...` + ready-to-copy `tinydb login --token ...` and Python snippet.
  - Table of active tokens with prefix, scope, role, created/expiry dates, and Revoke button.

### Step 9.5.1c — Remote SQL-over-HTTPS API (`/api/v1/*`)
- **Create:**
  - `tdb-net/src/app/api/v1/health/route.ts` (`GET`): Verifies PAT (`401` if invalid), pings internal `tinydb-server`, returns `{ ok: true, uid, dbScope, role }`.
  - `tdb-net/src/app/api/v1/databases/route.ts` (`GET`): Verifies PAT, lists the user's cloud/local `.db` files (filtered by `dbScope` if not `"*"`).
  - `tdb-net/src/app/api/v1/schema/route.ts` (`GET ?db=<name>`): Verifies PAT + DB scope, ensures the `.db` file is downloaded from GCS into `getUserLocalDbDir(uid)` if missing locally, opens a pooled `tinydb-server` session bound to that DB, sends `SCHEMA_INFO`, and returns `{ ok: true, schema }`.
  - `tdb-net/src/app/api/v1/query/route.ts` (`POST`):
    - Request JSON: `{ db: string, sql: string, params?: Array<string | number | boolean | null>, sessionId?: string, batchSize?: number }`.
    - Auth: `verifyPatFromRequest(req)`. Enforce `dbScope` (`"*"` or exact match).
    - Role enforcement:
      - If `pat.role === "viewer"`, reject non-read-only statements (anything other than `SELECT`, `WITH`, `EXPLAIN`, `PRAGMA`, `SHOW`) with `403` before execution (or bind the session to a matching DB role).
      - If `pat.role === "editor"`, reject DDL/user-admin statements (`DROP`, `ALTER`, `CREATE USER`, etc.) with `403`.
    - Session reuse for multi-statement transactions:
      - If `sessionId` is provided and belongs to the same `(uid, db)`, reuse that `PooledSession` (so `BEGIN;` → `INSERT ...` → `COMMIT;` works across HTTP requests!).
      - Otherwise allocate a session, authenticate against `master.auth`, ensure DB is downloaded from GCS and opened via `OPEN_DB`, and return `sessionId` in the response.
    - Parameterized execution:
      - If `params` is non-empty, use `PREPARE_STMT` + `EXEC_PREPARED` + `CLOSE_STMT` (using `tdb-net/src/lib/tinydb-wire.ts` — add `buildExecPreparedFrame` helper in `tinydb-wire.ts` if not already exported!).
      - Otherwise send `QUERY` (or `QUERY_STREAM` + `FETCH_BATCH` loop if `batchSize` is requested).
    - Auto-sync on write: If response is `UPDATE_OK`, call `scheduleDebouncedDbCloudSync(pat.uid, session.activeDb, () => checkpointSessionById(session.id))`.
    - Response JSON:
      ```json
      {
        "ok": true,
        "sessionId": "...",
        "kind": "result_set",
        "columns": ["id", "name"],
        "columnTypes": ["INT64", "VARCHAR"],
        "rows": [[1, "Alice"]],
        "cells": [[{"type": "INT64", "value": 1}, {"type": "VARCHAR", "value": "Alice"}]],
        "affectedRows": 0,
        "usedIndex": true,
        "elapsedMs": 0.42
      }
      ```
  - `tdb-net/src/app/api/v1/session/close/route.ts` (`POST { sessionId }`): Cleanly checkpoints and closes a remote pooled session.

### Gate 9.5.1 (MANDATORY before 9.5.2)
1. Verify `./tdb-net/node_modules/.bin/tsc -p tdb-net/tsconfig.json --noEmit` exits `0` with **0 errors**.
2. Verify `pat-auth.ts` unit logic (token generation, SHA-256 hashing, scope matching, expiry/revocation checks) via a small `node --experimental-strip-types` or `tsx` test script (or unit test).

---

## Sub-Task 9.5.2: Remote CLI (`tinydb login`, `tinydb connect`, `tinydb proxy`)

### Why
Developers want to work on their cloud-hosted Tdb Net databases directly from their local terminal (`tinydb connect app.db`) and connect DBeaver / DataGrip / `psql` through Cloud Run immediately (`tinydb proxy app.db --listen 127.0.0.1:5433`).

### Step 9.5.2a — Lightweight Zero-Dep Remote HTTP Client (`include/tinydb/cli/remote_client.hpp`, `src/cli/remote_client.cpp`)
- **Create:** `include/tinydb/cli/remote_client.hpp` and `src/cli/remote_client.cpp` (register in `CMakeLists.txt` on the `tinydb` executable target — **do NOT pollute `tinydb_core`**!).
- **Exact Requirements:**
  - Credentials file: `~/.tinydb/credentials.json` (created with mode `0600` on POSIX) storing `{ "url": "https://tinydb-net.web.app", "token": "tdb_pat_..." }`.
  - HTTP/HTTPS transport without adding external C++ library dependencies:
    - Implement `http_post_json(url, bearer_token, json_body)` and `http_get_json(url, bearer_token)` using `curl` CLI (`curl -sS --max-time 30 ...`) invoked safely via `fork`/`execvp` + pipes (POSIX) or `_popen` (Win32) — **never** pass the bearer token on the command line where `ps` can see it; pass `Authorization: Bearer ...` via stdin `-K -` config or `--header @-`!
  - Minimal JSON builder/parser helpers for `{ db, sql, params, sessionId }` request encoding and `{ ok, sessionId, kind, columns, cells, affectedRows, message, error }` response decoding.

### Step 9.5.2b — `tinydb login` & `tinydb connect` Subcommands in `main.cpp`
- **Modify:** `main.cpp` (next to the `serve` subcommand check around line 1919)
- **Exact Requirements:**
  - `tinydb login [--url https://tinydb-net.web.app] [--token <pat>]`:
    - If `--token` is omitted, prompt interactively on stdin (`Enter Personal Access Token (from Settings -> API Tokens): `).
    - Verify the token against `GET <url>/api/v1/health`.
    - On `ok: true`, write `~/.tinydb/credentials.json` (`0600`) and print `Authenticated against <url> (scope=<dbScope>, role=<role>)`.
  - `tinydb connect <db-name> [--url <url>] [--token <pat>] [--exec "<sql>"]`:
    - Loads credentials from flags or `~/.tinydb/credentials.json`.
    - If `--exec` is given, executes one statement via `POST /api/v1/query`, renders the Unicode box table (reusing `main.cpp`'s existing table printer), and exits `0` or `1`.
    - Otherwise starts an interactive remote REPL (`tinydb[cloud:<db-name>]> `):
      - Supports `.tables` and `.schema [table]` (via `GET /api/v1/schema?db=<db-name>`), `.ping` (`GET /api/v1/health`), `.dbs` (`GET /api/v1/databases`), `.exit`/`.quit` (calls `POST /api/v1/session/close` before exit).
      - Forwards SQL statements to `POST /api/v1/query` passing the sticky `sessionId` so `BEGIN;` / `COMMIT;` / `ROLLBACK;` transactions work seamlessly!

### Step 9.5.2c — `tinydb proxy` Local PostgreSQL Wire v3 Tunnel (`include/tinydb/cli/pg_proxy.hpp`, `src/cli/pg_proxy.cpp`)
- **Create:** `include/tinydb/cli/pg_proxy.hpp`, `src/cli/pg_proxy.cpp` (linked into `tinydb` executable in `CMakeLists.txt`).
- **Wire in `main.cpp`:** `tinydb proxy <db-name> [--listen 127.0.0.1:5433] [--url <url>] [--token <pat>]`
- **Exact Requirements:**
  - Listens on local TCP (`127.0.0.1:5433` by default) and handles multiple concurrent local clients (one `std::thread` per connection).
  - Speaks PostgreSQL Wire Protocol v3:
    - `SSLRequest` (`80877103`) → reply `'N'`.
    - `StartupMessage` (`196608`) → reply `AuthenticationOk` (`'R'`, 0), `ParameterStatus` (`server_version=15.0 (TinyDB)`, `client_encoding=UTF8`, `standard_conforming_strings=on`), `BackendKeyData`, `ReadyForQuery` (`'I'`).
    - Simple Query (`'Q'`) and Extended Query (`'P'`/`'B'`/`'D'`/`'E'`/`'C'`/`'S'`):
      - Intercepts common driver handshake probes (`SET ...`, `SELECT version()`, `SELECT current_database()`, `SELECT current_schema()`, `SHOW ...`) locally OR forwards SQL + bound params to `POST <url>/api/v1/query` with a per-connection `sessionId`.
      - Encodes returned `columns` + `cells` into PG `RowDescription` (`'T'`), `DataRow` (`'D'`), `CommandComplete` (`'C'`), and `ReadyForQuery` (`'Z'`).
      - On `Terminate` (`'X'`) or disconnect, calls `POST /api/v1/session/close`.
  - Prints startup banner:
    ```text
    TinyDB Cloud Proxy listening on postgresql://127.0.0.1:5433/<db-name>
    Connect with DBeaver, DataGrip, psql, or psycopg (SSL: disabled, auth: trust).
    ```

### Gate 9.5.2 (MANDATORY before 9.5.3)
1. Add C++ unit/integration test `Phase95RemoteClientAndPgProxyRoundTrip` in `tests/integration/sql_integration_test.cpp` (or `tests/unit/remote_cli_test.cpp`) spinning up a tiny local mock HTTP server in-process to verify:
   - `RemoteClient` JSON query + `sessionId` persistence + error handling.
   - `PgProxy` accepting a raw PG v3 `Startup` + `SimpleQuery` (`'Q'`) + `Terminate` (`'X'`) over loopback TCP and returning `RowDescription` + `DataRow` + `CommandComplete`.
2. Run:
   ```bash
   cmake --build build/release -j 8
   ctest --test-dir build/release --output-on-failure
   ./build/release/tinydb --help
   ```

---

## Sub-Task 9.5.3: Pure-Python DB-API 2.0 Client (`sdk/python/tinydb-client/`)

### Why
Python developers (FastAPI, scripts, pandas, notebooks) need a zero-compile `pip install` package that connects cleanly to any hosted Tdb Net database over HTTPS with standard PEP 249 ergonomics.

### Step 9.5.3a — Package Structure & PEP 249 Implementation
- **Create:**
  - `sdk/python/tinydb-client/pyproject.toml` (`name = "tinydb-client"`, `requires-python = ">=3.10"`, **zero runtime dependencies** — stdlib only!)
  - `sdk/python/tinydb-client/README.md`
  - `sdk/python/tinydb-client/src/tinydb_client/__init__.py`
  - `sdk/python/tinydb-client/src/tinydb_client/connection.py`
  - `sdk/python/tinydb-client/src/tinydb_client/cursor.py`
  - `sdk/python/tinydb-client/src/tinydb_client/errors.py`
  - `sdk/python/tinydb-client/src/tinydb_client/types.py`
- **Exact Requirements:**
  - PEP 249 module globals: `apilevel = "2.0"`, `threadsafety = 1`, `paramstyle = "qmark"`.
  - Standard PEP 249 exception hierarchy (`Error`, `InterfaceError`, `DatabaseError`, `DataError`, `OperationalError`, `IntegrityError`, `ProgrammingError`, `NotSupportedError`).
  - `connect(url: str, db: str, token: str | None = None, timeout: float = 30.0) -> Connection`:
    - If `token` is `None`, auto-loads from `TINYDB_TOKEN` env var or `~/.tinydb/credentials.json`!
  - `Connection`:
    - Context manager (`with tinydb_client.connect(...) as conn:`).
    - Maintains sticky `session_id` returned by `/api/v1/query`.
    - `cursor()`, `commit()` (sends `COMMIT;`), `rollback()` (sends `ROLLBACK;`), `close()` (calls `/api/v1/session/close`), `schema()` (calls `/api/v1/schema`).
  - `Cursor`:
    - `execute(sql, parameters=None)` (auto-normalizes Python values: `Decimal` → string, `UUID` → canonical string, `bytes` → hex/base64, `date`/`datetime` → ISO-8601; supports `?` params via `params` array).
    - `executemany(sql, seq_of_parameters)`.
    - `fetchone()`, `fetchmany(size=None)`, `fetchall()`, iterator protocol (`for row in cur:`), `description` (7-tuple per column), `rowcount`, `arraysize`, `close()`.
  - Typed cell decoding in `types.py` for all 11 TinyDB types:
    - `INT64` → `int`, `DOUBLE` → `float`, `VARCHAR` → `str`, `BOOL` → `bool`, `NULL` → `None`, `NUMERIC` → `decimal.Decimal`, `UUID` → `uuid.UUID`, `DATE` → `datetime.date`, `TIMESTAMP` → `datetime.datetime`, `JSON` → `dict`/`list` (parsed JSON), `BLOB` → `bytes`.

### Gate 9.5.3 (MANDATORY before 9.5.4)
1. **Create:** `sdk/python/tinydb-client/tests/test_client.py` using Python's built-in `http.server.ThreadingHTTPServer` + `unittest` verifying:
   - `connect()` + Bearer token auth header + `~/.tinydb/credentials.json` fallback.
   - `execute()` with `?` parameters, `executemany()`, `fetchone()`/`fetchmany()`/`fetchall()`, `description`, `rowcount`.
   - All 11 TinyDB type conversions (`NUMERIC` → `Decimal`, `UUID` → `UUID`, `DATE`/`TIMESTAMP`, `JSON`, `BLOB`, etc.).
   - Transaction flow (`BEGIN`/`COMMIT`/`ROLLBACK` preserving `sessionId` and calling `/api/v1/session/close` on `close()`).
   - Error mapping (`401`/`403` → `OperationalError`, SQL error → `DatabaseError`).
2. Run:
   ```bash
   PYTHONPATH=sdk/python/tinydb-client/src python3 -m unittest discover -s sdk/python/tinydb-client/tests -v
   ```

---

## Sub-Task 9.5.4: Minimal `pg_catalog.*` & `information_schema.*` Compatibility in `PgWireServer.java`

### Why
When DBeaver, DataGrip, `psql` (`\dt`, `\d table`), or `psycopg` connect over PostgreSQL Wire v3, they immediately issue metadata introspection queries against `pg_catalog.*` and `information_schema.*` before displaying schemas or running queries. Emulating these virtual catalog views inside `PgWireServer.java` makes standard Postgres tools work cleanly out of the box.

### Step 9.5.4a — Virtual Catalog Interceptor (`tinydb-net/tinydb-server/src/main/java/io/tinydb/server/pg/PgCatalogEmulator.java`)
- **Create:** `tinydb-net/tinydb-server/src/main/java/io/tinydb/server/pg/PgCatalogEmulator.java`
- **Modify:** `tinydb-net/tinydb-server/src/main/java/io/tinydb/server/pg/PgWireServer.java`
- **Exact Requirements:**
  - Read live schema from `session.schemaJson()` (parsed via existing `SchemaJsonParser`) and synthesize PostgreSQL-compatible result sets for:
    1. **Session & Server Probes:**
       - `SELECT version()` → `"PostgreSQL 15.0 (TinyDB)"`
       - `SELECT current_database()` → active DB filename (e.g., `"sample.db"`)
       - `SELECT current_schema()` / `SELECT current_schemas(...)` → `"public"` / `"{public}"`
       - `SHOW server_version` / `SHOW server_version_num` / `SHOW transaction_isolation` / `SHOW standard_conforming_strings` / `SHOW max_identifier_length` / `SHOW search_path`
       - `SELECT current_setting('...')` for the above settings
       - `SET ...` (silently succeed with `SET` command tag for client session settings like `application_name`, `extra_float_digits`, `DateStyle`, `TimeZone`, `search_path`, `statement_timeout`)
    2. **Schema / Namespace Queries (`pg_catalog.pg_namespace` / `information_schema.schemata`):**
       - Return single `public` namespace (`oid = 2200`, `nspname = 'public'`, `nspowner = 10`).
    3. **Tables & Views (`pg_catalog.pg_class` / `pg_catalog.pg_tables` / `information_schema.tables`):**
       - Map each TinyDB table (`relkind = 'r'`, `table_type = 'BASE TABLE'`) and each TinyDB view (`relkind = 'v'`, `table_type = 'VIEW'`) with deterministic synthetic OIDs (`16384 + index`), `relnamespace = 2200`, `table_schema = 'public'`.
       - Support simple `WHERE` filters commonly sent by DBeaver/DataGrip/`psql` (e.g. filtering by `relname`, `table_name`, `relkind`, `table_schema = 'public'`).
    4. **Columns (`pg_catalog.pg_attribute` / `information_schema.columns`):**
       - Map each column with 1-based `attnum`/`ordinal_position`, `attname`/`column_name`, `atttypid` (via `PgTypeOid`), `data_type` (`bigint`, `double precision`, `character varying`, `boolean`, `bytea`, `timestamp without time zone`, `date`, `json`, `numeric`, `uuid`), and `attnotnull`/`is_nullable`.
    5. **Types (`pg_catalog.pg_type`) & Indexes (`pg_catalog.pg_index` / `pg_catalog.pg_indexes`):**
       - Return rows for the 11 TinyDB types with matching OIDs from `PgTypeOid` and index definitions from `SchemaJsonParser`.
  - **Startup `database` routing in `PgWireServer.java`:**
    - If `startupParams.get("database")` specifies a database name/path that exists in the server's DB directory, bind the PG session to that `ManagedEngine` instead of always opening only the default DB!
  - Wire `PgCatalogEmulator` into **both** `handleSimpleQuery` (`'Q'`) and `ExtendedQuery` (`'P'`/`'B'`/`'D'`/`'E'`) so JDBC/DataGrip/DBeaver (which use Extended Query even for metadata!) receive proper `RowDescription` + `DataRow` responses.

### Gate 9.5.4 (Final Phase 9.5 Verification)
1. **Update:** `tinydb-net/tinydb-server/src/test/java/io/tinydb/server/pg/PgWireServerTest.java` adding tests for:
   - `SELECT current_database()`, `SELECT current_schema()`, `SHOW server_version`, `SET search_path TO public`.
   - `information_schema.tables` (returning created tables and views) and `information_schema.columns` (returning exact column names, types, nullability).
   - `pg_catalog.pg_namespace`, `pg_catalog.pg_class`, `pg_catalog.pg_attribute`, and `pg_catalog.pg_type` over both Simple Query and Extended Query.
2. Run full cross-stack verification:
   ```bash
   cmake --build build/release -j 8
   ctest --test-dir build/release --output-on-failure
   mvn -B -f tinydb-net/pom.xml test
   ./tdb-net/node_modules/.bin/tsc -p tdb-net/tsconfig.json --noEmit
   PYTHONPATH=sdk/python/tinydb-client/src python3 -m unittest discover -s sdk/python/tinydb-client/tests -v
   ```

---

## Phase 9.5 Progress & Verification Table (Agent MUST Fill After Each Sub-Task)

| Sub-Task | Scope | C++ Tests | Java Maven Tests | Next.js `tsc` | Python Tests | Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Baseline (Post-Phase 9)** | Commit `2d02073`, ABI v5 | 99/99 | 33/33 | 0 errors | _n/a_ | Done |
| **9.5.1 PATs + SQL-over-HTTPS** | `pat-auth.ts`, `/api/tokens`, `/settings/tokens`, `/api/v1/*` | _unchanged_ | _unchanged_ | 0 errors | _n/a_ | Done |
| **9.5.2 Remote CLI & PG Proxy** | `tinydb login`, `tinydb connect`, `tinydb proxy --listen 5433` | 100/100 | _unchanged_ | _unchanged_ | _n/a_ | Done |
| **9.5.3 Python DB-API 2.0 SDK** | `sdk/python/tinydb-client` (PEP 249, 11 types, zero deps) | _unchanged_ | _unchanged_ | _unchanged_ | 4/4 | Done |
| **9.5.4 `pg_catalog` Emulation** | `PgCatalogEmulator.java`, `PgWireServer.java`, DBeaver/DataGrip probes | 100/100 | 34/34 | 0 errors | 4/4 | Done |
