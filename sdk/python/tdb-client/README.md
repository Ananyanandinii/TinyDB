# tdb-client

Zero-dependency pure-Python **PEP 249 (DB-API 2.0)** client for remote TDB databases hosted on Tdb Net.

## Quickstart

```python
import tdb_client

with tdb_client.connect("https://tdb-studio.web.app", db="app.db") as conn:
    cur = conn.cursor()
    cur.execute("SELECT id, name FROM users WHERE id = ?", (1,))
    print(cur.fetchall())
```

If `token` is omitted, `connect()` automatically checks the `TDB_TOKEN` environment variable and `~/.tdb/credentials.json` (written by `tdb login`).
