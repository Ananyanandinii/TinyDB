from __future__ import annotations

import datetime
import decimal
import os
import pathlib
import tempfile
import unittest
import uuid
from unittest import mock

import tdb_client
from tdb_client.errors import (
    IntegrityError,
    InterfaceError,
    OperationalError,
    ProgrammingError,
)
from tdb_client.local import LocalConnection, find_native_library, normalize_local_path


class TestTdbLocalClient(unittest.TestCase):
    def setUp(self) -> None:
        self.lib_path = find_native_library()

    def test_normalize_local_path(self) -> None:
        p = normalize_local_path("file:///tmp/example%20db/vlyxir.db")
        self.assertEqual(p, pathlib.Path("/tmp/example db/vlyxir.db"))
        with self.assertRaises(InterfaceError):
            normalize_local_path("   ")
        with self.assertRaises(InterfaceError):
            normalize_local_path("file://remotehost/tmp/a.db")

    def test_connect_routing_forms(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = pathlib.Path(tmp) / "route.db"

            # Positional string path
            with tdb_client.connect(str(db_file)) as conn:
                self.assertIsInstance(conn, LocalConnection)
                self.assertEqual(conn.path, db_file)

            # PathLike object
            with tdb_client.connect(db_file) as conn:
                self.assertIsInstance(conn, LocalConnection)

            # Explicit path= keyword
            with tdb_client.connect(path=str(db_file)) as conn:
                self.assertIsInstance(conn, LocalConnection)

            # db= keyword without url
            with tdb_client.connect(db=str(db_file)) as conn:
                self.assertIsInstance(conn, LocalConnection)

            # file:// URI
            with tdb_client.connect(db_file.as_uri()) as conn:
                self.assertIsInstance(conn, LocalConnection)

            # open_local helper
            with tdb_client.open_local(db_file, lib_path=self.lib_path) as conn:
                self.assertIsInstance(conn, LocalConnection)
                self.assertEqual(conn.lib_path, self.lib_path.resolve())

            # Remote URL without token still routes to remote Connection and fails auth
            with mock.patch.dict(os.environ, {"HOME": tmp}, clear=False):
                os.environ.pop("TDB_TOKEN", None)
                with self.assertRaises(OperationalError):
                    tdb_client.connect("https://tdb-studio.web.app", db="app.db")

            # Empty url string keeps existing InterfaceError
            with self.assertRaises(InterfaceError):
                tdb_client.connect("", db="app.db", token="tdb_pat_x")

    def test_crud_fetch_methods_executemany_and_schema(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = pathlib.Path(tmp) / "app.db"
            with tdb_client.open_local(db_file) as conn:
                cur = conn.cursor()
                cur.execute(
                    "CREATE TABLE users (id INT64 PRIMARY KEY, name VARCHAR NOT NULL)"
                )
                cur.executemany(
                    "INSERT INTO users (id, name) VALUES (?, ?)",
                    [(1, "Alice"), (2, "Bob"), (3, "Carol")],
                )
                self.assertEqual(cur.rowcount, 3)

                # Empty executemany is a no-op
                cur.executemany("INSERT INTO users (id, name) VALUES (?, ?)", [])
                self.assertEqual(cur.rowcount, 0)

                cur.execute("SELECT id, name FROM users ORDER BY id ASC")
                self.assertEqual(cur.rowcount, 3)
                assert cur.description is not None
                self.assertEqual([d[0] for d in cur.description], ["id", "name"])
                self.assertEqual([d[1] for d in cur.description], ["INT64", "VARCHAR"])
                self.assertEqual(cur.fetchone(), (1, "Alice"))
                self.assertEqual(cur.fetchmany(1), [(2, "Bob")])
                self.assertEqual(cur.fetchall(), [(3, "Carol")])
                self.assertIsNone(cur.fetchone())

                # Parameterized SELECT
                cur.execute("SELECT name FROM users WHERE id = ?", (2,))
                self.assertEqual(cur.fetchall(), [("Bob",)])

                # Schema metadata
                sc = conn.schema()
                self.assertEqual(sc["tables"][0]["name"], "users")
                self.assertEqual(sc["tables"][0]["columns"][0]["type"], "INT64")
                self.assertEqual(sc["tables"][0]["columns"][1]["type"], "VARCHAR")

                conn.checkpoint()

            # Re-open and confirm persistence on disk
            with tdb_client.connect(db_file) as conn:
                cur = conn.cursor()
                cur.execute("SELECT id, name FROM users ORDER BY id ASC")
                self.assertEqual(cur.fetchall(), [(1, "Alice"), (2, "Bob"), (3, "Carol")])

    def test_all_11_types_round_trip(self) -> None:
        sample_uuid = uuid.UUID("550e8400-e29b-41d4-a716-446655440000")
        sample_date = datetime.date(2026, 12, 27)
        sample_ts = datetime.datetime(2026, 12, 27, 10, 20, 30, 123456, tzinfo=datetime.timezone.utc)
        sample_blob = b"\x00\xde\xad\xbe\xef\x00"
        sample_json = {"k": [1, 2], "ok": True}
        sample_num = decimal.Decimal("123.45")

        with tempfile.TemporaryDirectory() as tmp:
            db_file = pathlib.Path(tmp) / "types.db"
            with tdb_client.open_local(db_file) as conn:
                cur = conn.cursor()
                cur.execute(
                    """
                    CREATE TABLE all_types (
                        id INT64 PRIMARY KEY,
                        c_dbl DOUBLE,
                        c_str VARCHAR,
                        c_bool BOOL,
                        c_null VARCHAR,
                        c_num NUMERIC,
                        c_uuid UUID,
                        c_date DATE,
                        c_ts TIMESTAMP,
                        c_json JSON,
                        c_blob BLOB
                    )
                    """
                )
                cur.execute(
                    "INSERT INTO all_types VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        42,
                        3.25,
                        "alice",
                        True,
                        None,
                        sample_num,
                        sample_uuid,
                        sample_date,
                        sample_ts,
                        sample_json,
                        sample_blob,
                    ),
                )
                cur.execute("SELECT * FROM all_types WHERE id = ?", (42,))
                row = cur.fetchone()
                assert row is not None
                self.assertEqual(row[0], 42)
                self.assertIsInstance(row[0], int)
                self.assertAlmostEqual(row[1], 3.25)
                self.assertEqual(row[2], "alice")
                self.assertIs(row[3], True)
                self.assertIsNone(row[4])
                self.assertEqual(row[5], sample_num)
                self.assertEqual(row[6], sample_uuid)
                self.assertEqual(row[7], sample_date)
                self.assertEqual(row[8], sample_ts)
                self.assertEqual(row[9], sample_json)
                self.assertEqual(row[10], sample_blob)

    def test_transactions_and_error_mapping(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = pathlib.Path(tmp) / "tx.db"
            with tdb_client.open_local(db_file) as conn:
                cur = conn.cursor()
                cur.execute("CREATE TABLE items (id INT64 PRIMARY KEY, val VARCHAR)")
                cur.execute("INSERT INTO items VALUES (1, 'a')")
                self.assertFalse(conn.in_transaction())
                conn.commit()  # safe no-op outside transaction
                conn.rollback()  # safe no-op outside transaction

                # Explicit rollback
                cur.execute("BEGIN;")
                self.assertTrue(conn.in_transaction())
                cur.execute("INSERT INTO items VALUES (2, 'b')")
                conn.rollback()
                self.assertFalse(conn.in_transaction())
                cur.execute("SELECT id FROM items ORDER BY id")
                self.assertEqual(cur.fetchall(), [(1,)])

                # Duplicate key -> IntegrityError
                with self.assertRaises(IntegrityError):
                    cur.execute("INSERT INTO items VALUES (1, 'dup')")

                # Syntax error -> ProgrammingError
                with self.assertRaises(ProgrammingError):
                    cur.execute("SELEC * FORM items")

            # Auto-rollback on exception exiting context manager
            with self.assertRaises(RuntimeError):
                with tdb_client.open_local(db_file) as conn:
                    cur = conn.cursor()
                    cur.execute("BEGIN;")
                    cur.execute("INSERT INTO items VALUES (3, 'c')")
                    raise RuntimeError("boom")

            with tdb_client.open_local(db_file) as conn:
                cur = conn.cursor()
                cur.execute("SELECT id FROM items ORDER BY id")
                self.assertEqual(cur.fetchall(), [(1,)])

            # Closed connection rejects operations
            with self.assertRaises(ProgrammingError):
                conn.cursor()

    def test_encrypted_database_and_missing_lib_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = pathlib.Path(tmp) / "secret.db"
            with tdb_client.open_local(db_file, encryption_key="s3cr3t-pass!") as conn:
                cur = conn.cursor()
                cur.execute("CREATE TABLE secrets (id INT64 PRIMARY KEY, note VARCHAR)")
                cur.execute("INSERT INTO secrets VALUES (1, 'top-secret')")

            with tdb_client.open_local(db_file, encryption_key="s3cr3t-pass!") as conn:
                cur = conn.cursor()
                cur.execute("SELECT note FROM secrets WHERE id = 1")
                self.assertEqual(cur.fetchall(), [("top-secret",)])

            with self.assertRaises(OperationalError):
                tdb_client.open_local(db_file, encryption_key="wrong-key")

            with self.assertRaises(OperationalError):
                tdb_client.open_local(db_file, lib_path=pathlib.Path(tmp) / "missing.dylib")


if __name__ == "__main__":
    unittest.main()
