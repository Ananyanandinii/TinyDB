# tdb-client

Zero-dependency, pure-Python **PEP 249 (DB-API 2.0)** client for connecting to **local TDB `.db` files** (in-process via the native C ABI v5 library) and **remote TDB databases** hosted on **Tdb Net** (`https://tdb-studio.web.app`) over HTTPS.

## Features

- **Zero runtime dependencies** — uses only the Python standard library (`ctypes`, `urllib`, `json`, `decimal`, `datetime`, `uuid`).
- **Local & remote modes** — open `.db` files directly on disk (`tdb_client.open_local("vlyxir.db")` or `tdb_client.connect("vlyxir.db")`) or connect over HTTPS with a PAT (`tdb_client.connect("https://tdb-studio.web.app", db="app.db")`).
- **PEP 249 (DB-API 2.0) compliant** — `apilevel = "2.0"`, `threadsafety = 1`, `paramstyle = "qmark"`.
- **Full 11-type fidelity** — automatic encoding and decoding for `NULL`, `INT64`, `DOUBLE`, `VARCHAR`, `BOOL`, `BLOB`, `TIMESTAMP`, `DATE`, `JSON`, `NUMERIC`, and `UUID`.
- **Parameterized queries & batches** — safe `?` placeholders via `execute()` and `executemany()`.
- **Persistent logical sessions & transactions** — supports `commit()`, `rollback()`, and automatic rollback on unhandled exceptions inside `with` blocks.
- **Schema inspection** — built-in `conn.schema()` helper to fetch remote table/column metadata.

## Requirements

- Python **3.9+**
- A Personal Access Token (`tdb_pat_...`) generated from **Tdb Net → Settings → Tokens** (or via `tdb login`).

## Installation

```bash
pip install tdb-client
```

## Authentication

When `token` is omitted from `tdb_client.connect(...)`, the client checks sources in this order:

1. Explicit `token=` keyword argument
2. `TDB_TOKEN` environment variable
3. `~/.tdb/credentials.json` (created automatically when you run `tdb login`)

If no token is found, `connect()` raises `tdb_client.OperationalError`.

## Quickstart

### Local `.db` Files (No Server or Token Required)

Open a local `.db` file directly in-process via the installed TDB native shared library (`libtdb.dylib` / `libtdb.so` / `tdb.dll`):

```python
import tdb_client

# Either shorthand works:
with tdb_client.open_local("vlyxir.db") as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT id, name FROM users WHERE id = ?", (1,))
        print(cur.fetchall())

# Or via connect():
with tdb_client.connect("vlyxir.db") as conn:
    print(conn.schema())
```

Supported local entry points and options:
- `tdb_client.open_local(path, *, encryption_key=None, lib_path=None, user=None, password=None)`
- `tdb_client.connect("vlyxir.db")`, `tdb_client.connect(path="vlyxir.db")`, `tdb_client.connect(db="vlyxir.db")`, `tdb_client.connect(Path("vlyxir.db"))`, or `tdb_client.connect("file:///abs/path/vlyxir.db")`
- Native library discovery checks: explicit `lib_path=`, `TDB_LIB_PATH`, sibling `../lib` of the `tdb` CLI binary on `PATH`, package directory, repo `dist/lib` / `build*` directories, standard system prefixes (`~/.local/lib`, `/usr/local/lib`, `/opt/homebrew/lib`, `/usr/lib`), and `ctypes.util.find_library`.

> **Note:** Opening local files does **not** require `tdb-net`, Google Cloud, or a Personal Access Token, and requires no cloud redeploy.

### Remote Databases (HTTPS + PAT)

```python
import tdb_client

with tdb_client.connect("https://tdb-studio.web.app", db="app.db") as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT id, name FROM users WHERE id = ?", (1,))
        print(cur.fetchall())
```

### Passing a Token Explicitly

```python
import os
import tdb_client

conn = tdb_client.connect(
    url="https://tdb-studio.web.app",
    db="app.db",
    token=os.environ["TDB_TOKEN"],
    timeout=30.0,  # seconds (default: 30.0)
)
```

## Common Usage

### Parameterized Queries & `executemany()`

`tdb-client` uses `qmark` (`?`) positional placeholders:

```python
import decimal
import uuid
import tdb_client

with tdb_client.connect("https://tdb-studio.web.app", db="store.db") as conn:
    cur = conn.cursor()

    cur.execute(
        "INSERT INTO orders (id, customer, total) VALUES (?, ?, ?)",
        (uuid.uuid4(), "Acme Corp", decimal.Decimal("149.99")),
    )

    cur.executemany(
        "INSERT INTO items (name, qty) VALUES (?, ?)",
        [("Widget", 3), ("Gadget", 5)],
    )
    print("Affected rows:", cur.rowcount)
    conn.commit()
```

### Fetching Results

```python
cur.execute("SELECT id, name FROM users ORDER BY id ASC")

row = cur.fetchone()       # next row tuple or None
batch = cur.fetchmany(10)  # up to 10 rows (defaults to cur.arraysize)
rest = cur.fetchall()      # all remaining rows

# Or iterate directly:
cur.execute("SELECT id, name FROM users")
for row in cur:
    print(row)

print(cur.description)  # [(col_name, type_code, None, None, None, None, None), ...]
print(cur.rowcount)     # row count for SELECT or affected rows for DML
```

### Transactions

Exiting a `with tdb_client.connect(...)` block automatically rolls back if an exception is raised and closes the remote session:

```python
with tdb_client.connect("https://tdb-studio.web.app", db="app.db") as conn:
    cur = conn.cursor()
    cur.execute("BEGIN;")
    cur.execute("UPDATE accounts SET balance = balance - ? WHERE id = ?", (100, 1))
    cur.execute("UPDATE accounts SET balance = balance + ? WHERE id = ?", (100, 2))
    conn.commit()  # or conn.rollback()
```

### Inspecting Schema

```python
with tdb_client.connect("https://tdb-studio.web.app", db="app.db") as conn:
    print(conn.schema())
```

## API Reference

### Module Globals

| Name | Value |
| :--- | :--- |
| `apilevel` | `"2.0"` |
| `threadsafety` | `1` |
| `paramstyle` | `"qmark"` |
| `connect(url, db, token=None, timeout=30.0)` | Returns a `Connection` |

### `Connection`

- `cursor() -> Cursor` — open a new cursor.
- `commit() -> None` — sends `COMMIT;` if a session is active.
- `rollback() -> None` — sends `ROLLBACK;` if a session is active.
- `schema() -> dict[str, Any]` — fetches schema metadata via `GET /api/v1/schema`.
- `close() -> None` — closes the connection and releases the remote session (`POST /api/v1/session/close`).
- Properties: `session_id`, `closed`.

### `Cursor`

- `execute(operation, parameters=None) -> Cursor`
- `executemany(operation, seq_of_parameters) -> Cursor`
- `fetchone() -> tuple | None`
- `fetchmany(size=None) -> list[tuple]`
- `fetchall() -> list[tuple]`
- `close() -> None`
- Attributes: `description`, `rowcount`, `arraysize` (default `1`).
- Also supports iteration (`for row in cur:`) and `with` context management.

## Data Type Mapping

| TDB Wire Type | Python Type (Encoded & Decoded) |
| :--- | :--- |
| `NULL` | `None` |
| `INT64` | `int` |
| `DOUBLE` | `float` |
| `VARCHAR` | `str` |
| `BOOL` | `bool` |
| `BLOB` | `bytes` (`bytes`/`bytearray`/`memoryview` accepted on input) |
| `DATE` | `datetime.date` |
| `TIMESTAMP` | `datetime.datetime` |
| `JSON` | `dict` / `list` |
| `NUMERIC` | `decimal.Decimal` |
| `UUID` | `uuid.UUID` |

## Exceptions

Follows the standard PEP 249 exception hierarchy:

- `Error` (base)
  - `InterfaceError` — invalid client input or malformed server response
  - `DatabaseError` — SQL errors / HTTP `4xx` responses (excluding auth)
    - `DataError`
    - `OperationalError` — missing token, HTTP `401`/`403`, `5xx`, or network/timeout failures
    - `IntegrityError`
    - `InternalError`
    - `ProgrammingError` — empty SQL or operating on a closed cursor/connection
    - `NotSupportedError`
- `Warning`

## Troubleshooting

### macOS `CERTIFICATE_VERIFY_FAILED` (Python.org installer)

If you installed Python from `python.org` on macOS and see `ssl.SSLCertVerificationError: certificate verify failed`, run Python's bundled certificate installer once:

```bash
"/Applications/Python 3.15/Install Certificates.command"
```

*(Replace `3.15` with your installed Python version.)*

## Links

- **Tdb Net Studio:** https://tdb-studio.web.app
- **Source & Docs:** https://github.com/Vlyxir/TinyDB
- **Issues:** https://github.com/Vlyxir/TinyDB/issues

## License

MIT License — see [LICENSE](https://github.com/Vlyxir/TinyDB/blob/main/sdk/python/tdb-client/LICENSE).

*(The core TDB engine and server in the parent repository are licensed separately under GPL v3.)*
