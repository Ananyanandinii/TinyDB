# tinydb-client

Zero-dependency pure-Python **PEP 249 (DB-API 2.0)** client for remote TinyDB databases hosted on Tdb Net.

## Quickstart

```python
import tinydb_client

with tinydb_client.connect("https://tinydb-net.web.app", db="app.db") as conn:
    cur = conn.cursor()
    cur.execute("SELECT id, name FROM users WHERE id = ?", (1,))
    print(cur.fetchall())
```

If `token` is omitted, `connect()` automatically checks the `TINYDB_TOKEN` environment variable and `~/.tinydb/credentials.json` (written by `tinydb login`).
