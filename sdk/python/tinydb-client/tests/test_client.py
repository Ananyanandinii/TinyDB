from __future__ import annotations

import datetime
import decimal
import http.server
import json
import os
import pathlib
import tempfile
import threading
import unittest
import uuid
from unittest import mock

import tinydb_client
from tinydb_client.errors import DatabaseError, OperationalError


class _MockTinyDbHandler(http.server.BaseHTTPRequestHandler):
    log_requests: list[tuple[str, str, dict[str, str], dict[str, object] | None]] = []
    close_calls: list[str] = []

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, body: dict[str, object]) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path.startswith("/api/v1/schema"):
            self._send_json(
                200,
                {
                    "ok": True,
                    "sessionId": "py-sess-1",
                    "schema": {"tables": [{"name": "items", "columns": []}]},
                },
            )
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
        auth = self.headers.get("Authorization", "")
        self.__class__.log_requests.append(("POST", self.path, {"Authorization": auth}, body))

        if auth == "Bearer bad_token":
            self._send_json(401, {"ok": False, "error": "Invalid token"})
            return
        if auth == "Bearer viewer_token":
            self._send_json(403, {"ok": False, "error": "Forbidden"})
            return

        if self.path == "/api/v1/session/close":
            self.__class__.close_calls.append(str(body.get("sessionId", "")))
            self._send_json(200, {"ok": True, "closed": True})
            return

        if self.path == "/api/v1/query":
            sql = str(body.get("sql", ""))
            if "BAD_SQL" in sql:
                self._send_json(400, {"ok": False, "error": "Syntax error"})
                return
            if sql.startswith("INSERT"):
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "sessionId": "py-sess-1",
                        "kind": "update_ok",
                        "affectedRows": 1,
                        "message": "INSERT 1",
                    },
                )
                return
            if "ALL_TYPES" in sql:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "sessionId": "py-sess-1",
                        "kind": "result_set",
                        "columns": [
                            "c_int",
                            "c_dbl",
                            "c_str",
                            "c_bool",
                            "c_null",
                            "c_num",
                            "c_uuid",
                            "c_date",
                            "c_ts",
                            "c_json",
                            "c_blob",
                        ],
                        "columnTypes": [
                            "INT64",
                            "DOUBLE",
                            "VARCHAR",
                            "BOOL",
                            "NULL",
                            "NUMERIC",
                            "UUID",
                            "DATE",
                            "TIMESTAMP",
                            "JSON",
                            "BLOB",
                        ],
                        "cells": [
                            [
                                {"type": "INT64", "value": 42},
                                {"type": "DOUBLE", "value": 3.25},
                                {"type": "VARCHAR", "value": "alice"},
                                {"type": "BOOL", "value": True},
                                {"type": "NULL", "value": None},
                                {"type": "NUMERIC", "value": "123.45"},
                                {
                                    "type": "UUID",
                                    "value": "550e8400-e29b-41d4-a716-446655440000",
                                },
                                {"type": "DATE", "value": "2026-12-27"},
                                {"type": "TIMESTAMP", "value": "2026-12-27T10:20:30Z"},
                                {"type": "JSON", "value": '{"k": [1, 2]}'},
                                {"type": "BLOB", "value": "0xdeadbeef"},
                            ]
                        ],
                    },
                )
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "sessionId": "py-sess-1",
                    "kind": "result_set",
                    "columns": ["id", "name"],
                    "columnTypes": ["INT64", "VARCHAR"],
                    "cells": [
                        [{"type": "INT64", "value": 1}, {"type": "VARCHAR", "value": "Alice"}],
                        [{"type": "INT64", "value": 2}, {"type": "VARCHAR", "value": "Bob"}],
                        [{"type": "INT64", "value": 3}, {"type": "VARCHAR", "value": "Carol"}],
                    ],
                },
            )
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


class TestTinyDbPythonClient(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockTinyDbHandler)
        cls.port = cls.server.server_address[1]
        cls.url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self) -> None:
        _MockTinyDbHandler.log_requests.clear()
        _MockTinyDbHandler.close_calls.clear()

    def test_pep249_globals(self) -> None:
        self.assertEqual(tinydb_client.apilevel, "2.0")
        self.assertEqual(tinydb_client.threadsafety, 1)
        self.assertEqual(tinydb_client.paramstyle, "qmark")

    def test_credentials_file_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cred_dir = pathlib.Path(tmp) / ".tinydb"
            cred_dir.mkdir(parents=True)
            (cred_dir / "credentials.json").write_text(
                json.dumps({"url": self.url, "token": "tdb_pat_file"}), encoding="utf-8"
            )
            with mock.patch.dict(os.environ, {"HOME": tmp}, clear=False):
                os.environ.pop("TINYDB_TOKEN", None)
                with tinydb_client.connect(self.url, db="app.db") as conn:
                    cur = conn.cursor()
                    cur.execute("SELECT id, name FROM users")
                    self.assertEqual(cur.fetchone(), (1, "Alice"))
            self.assertEqual(
                _MockTinyDbHandler.log_requests[0][2]["Authorization"],
                "Bearer tdb_pat_file",
            )

    def test_fetch_methods_executemany_and_all_11_types(self) -> None:
        with tinydb_client.connect(self.url, db="app.db", token="tdb_pat_ok") as conn:
            cur = conn.cursor()
            cur.execute("SELECT id, name FROM users WHERE id >= ?", (1,))
            self.assertEqual(cur.rowcount, 3)
            self.assertEqual(cur.description[0][0], "id")
            self.assertEqual(cur.description[0][1], "INT64")
            self.assertEqual(cur.fetchone(), (1, "Alice"))
            self.assertEqual(cur.fetchmany(1), [(2, "Bob")])
            self.assertEqual(cur.fetchall(), [(3, "Carol")])
            self.assertIsNone(cur.fetchone())

            # executemany
            cur.executemany(
                "INSERT INTO users VALUES (?, ?)",
                [(10, decimal.Decimal("9.99")), (11, uuid.UUID("550e8400-e29b-41d4-a716-446655440000"))],
            )
            self.assertEqual(cur.rowcount, 2)

            # All 11 TinyDB types
            cur.execute("SELECT ALL_TYPES")
            row = cur.fetchone()
            assert row is not None
            self.assertEqual(row[0], 42)
            self.assertIsInstance(row[0], int)
            self.assertAlmostEqual(row[1], 3.25)
            self.assertEqual(row[2], "alice")
            self.assertIs(row[3], True)
            self.assertIsNone(row[4])
            self.assertEqual(row[5], decimal.Decimal("123.45"))
            self.assertEqual(row[6], uuid.UUID("550e8400-e29b-41d4-a716-446655440000"))
            self.assertEqual(row[7], datetime.date(2026, 12, 27))
            self.assertIsInstance(row[8], datetime.datetime)
            self.assertEqual(row[9], {"k": [1, 2]})
            self.assertEqual(row[10], b"\xde\xad\xbe\xef")

            # schema helper & sticky sessionId on commit/rollback
            sc = conn.schema()
            self.assertEqual(sc["tables"][0]["name"], "items")
            conn.commit()
            conn.rollback()

        self.assertEqual(_MockTinyDbHandler.close_calls, ["py-sess-1"])

    def test_error_mapping(self) -> None:
        with tinydb_client.connect(self.url, db="app.db", token="bad_token") as conn:
            with self.assertRaises(OperationalError):
                conn.cursor().execute("SELECT 1")

        with tinydb_client.connect(self.url, db="app.db", token="viewer_token") as conn:
            with self.assertRaises(OperationalError):
                conn.cursor().execute("DROP TABLE t")

        with tinydb_client.connect(self.url, db="app.db", token="tdb_pat_ok") as conn:
            with self.assertRaises(DatabaseError):
                conn.cursor().execute("BAD_SQL")


if __name__ == "__main__":
    unittest.main()
