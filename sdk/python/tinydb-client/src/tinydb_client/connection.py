"""PEP 249 (DB-API 2.0) Connection implementation over TinyDB HTTPS API."""

from __future__ import annotations

import json
import os
import pathlib
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .cursor import Cursor
from .errors import DatabaseError, InterfaceError, OperationalError, ProgrammingError


def _load_default_token() -> str | None:
    env_tok = os.environ.get("TINYDB_TOKEN", "").strip()
    if env_tok:
        return env_tok
    cred_path = pathlib.Path.home() / ".tinydb" / "credentials.json"
    try:
        raw = json.loads(cred_path.read_text(encoding="utf-8"))
        tok = str(raw.get("token", "")).strip()
        return tok or None
    except OSError:
        return None
    except ValueError:
        return None


class Connection:
    """Persistent logical connection to a remote TinyDB `.db` file."""

    def __init__(
        self,
        url: str,
        db: str,
        token: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        base_url = url.strip().rstrip("/")
        if not base_url:
            raise InterfaceError("Server URL must not be empty.")
        db_name = db.strip()
        if not db_name:
            raise InterfaceError("Database name must not be empty.")

        resolved_token = (token.strip() if token else None) or _load_default_token()
        if not resolved_token:
            raise OperationalError(
                "Missing Personal Access Token. Pass token=..., set TINYDB_TOKEN, "
                "or run 'tinydb login'."
            )

        self._base_url = base_url
        self._db = db_name
        self._token = resolved_token
        self._timeout = timeout
        self._session_id: str | None = None
        self._closed = False

    @property
    def session_id(self) -> str | None:
        return self._session_id

    @property
    def closed(self) -> bool:
        return self._closed

    def _request_json(
        self, method: str, path: str, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        url = f"{self._base_url}{path}"
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
        }
        data_bytes: bytes | None = None
        if body is not None:
            data_bytes = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data_bytes, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                raw = resp.read().decode("utf-8")
                parsed = json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            raw_err = exc.read().decode("utf-8", errors="replace")
            msg = raw_err
            try:
                err_obj = json.loads(raw_err)
                msg = str(err_obj.get("error") or err_obj.get("message") or raw_err)
            except ValueError:
                pass
            if exc.code in (401, 403):
                raise OperationalError(f"HTTP {exc.code}: {msg}") from exc
            if 400 <= exc.code < 500:
                raise DatabaseError(msg) from exc
            raise OperationalError(f"HTTP {exc.code}: {msg}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise OperationalError(f"Connection failed: {exc}") from exc

        if not isinstance(parsed, dict):
            raise InterfaceError("Expected JSON object response from server.")
        if parsed.get("ok") is False:
            raise DatabaseError(str(parsed.get("error") or parsed.get("message") or "Query failed"))
        return parsed

    def _execute_sql(self, sql: str, params: list[Any]) -> dict[str, Any]:
        if self._closed:
            raise ProgrammingError("Connection is closed.")
        payload: dict[str, Any] = {"db": self._db, "sql": sql}
        if params:
            payload["params"] = params
        if self._session_id:
            payload["sessionId"] = self._session_id
        data = self._request_json("POST", "/api/v1/query", payload)
        sid = data.get("sessionId")
        if isinstance(sid, str) and sid:
            self._session_id = sid
        return data

    def cursor(self) -> Cursor:
        if self._closed:
            raise ProgrammingError("Connection is closed.")
        return Cursor(self)

    def commit(self) -> None:
        if self._closed:
            raise ProgrammingError("Connection is closed.")
        if self._session_id:
            self._execute_sql("COMMIT;", [])

    def rollback(self) -> None:
        if self._closed:
            raise ProgrammingError("Connection is closed.")
        if self._session_id:
            self._execute_sql("ROLLBACK;", [])

    def schema(self) -> dict[str, Any]:
        if self._closed:
            raise ProgrammingError("Connection is closed.")
        query = urllib.parse.urlencode(
            {"db": self._db, **({"sessionId": self._session_id} if self._session_id else {})}
        )
        data = self._request_json("GET", f"/api/v1/schema?{query}")
        sid = data.get("sessionId")
        if isinstance(sid, str) and sid:
            self._session_id = sid
        return dict(data.get("schema") or {})

    def close(self) -> None:
        if self._closed:
            return
        sid = self._session_id
        self._closed = True
        self._session_id = None
        if sid:
            try:
                self._request_json("POST", "/api/v1/session/close", {"sessionId": sid})
            except Exception:
                pass

    def __enter__(self) -> Connection:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc_type is not None and not self._closed:
            try:
                self.rollback()
            except Exception:
                pass
        self.close()
