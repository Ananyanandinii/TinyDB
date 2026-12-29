"""Embedded local-file PEP 249 (DB-API 2.0) implementation via TDB C ABI v5."""

from __future__ import annotations

import ctypes
import ctypes.util
import datetime
import decimal
import json
import os
import pathlib
import shutil
import sys
import threading
import urllib.parse
import urllib.request
import uuid
from typing import Any, Iterable, Iterator, Sequence

from .errors import (
    DatabaseError,
    DataError,
    IntegrityError,
    InterfaceError,
    InternalError,
    OperationalError,
    ProgrammingError,
)

EXPECTED_ABI_VERSION = 5

# tdb_data_type enum (include/tdb/c_api.h)
TDB_TYPE_NULL = 0
TDB_TYPE_INT64 = 1
TDB_TYPE_DOUBLE = 2
TDB_TYPE_VARCHAR = 3
TDB_TYPE_BOOL = 4
TDB_TYPE_BLOB = 5
TDB_TYPE_TIMESTAMP = 6
TDB_TYPE_DATE = 7
TDB_TYPE_JSON = 8
TDB_TYPE_NUMERIC = 9
TDB_TYPE_UUID = 10

_TYPE_NAMES: dict[int, str] = {
    TDB_TYPE_NULL: "NULL",
    TDB_TYPE_INT64: "INT64",
    TDB_TYPE_DOUBLE: "DOUBLE",
    TDB_TYPE_VARCHAR: "VARCHAR",
    TDB_TYPE_BOOL: "BOOL",
    TDB_TYPE_BLOB: "BLOB",
    TDB_TYPE_TIMESTAMP: "TIMESTAMP",
    TDB_TYPE_DATE: "DATE",
    TDB_TYPE_JSON: "JSON",
    TDB_TYPE_NUMERIC: "NUMERIC",
    TDB_TYPE_UUID: "UUID",
}

# tdb_error_code enum (include/tdb/c_api.h)
TDB_ERR_IO = 0
TDB_ERR_CORRUPT_PAGE = 1
TDB_ERR_OUT_OF_MEMORY = 2
TDB_ERR_KEY_NOT_FOUND = 3
TDB_ERR_DUPLICATE_KEY = 4
TDB_ERR_SYNTAX = 5
TDB_ERR_SEMANTIC = 6
TDB_ERR_CONSTRAINT_VIOLATION = 7
TDB_ERR_TX_ABORTED = 8
TDB_ERR_DEADLOCK = 9
TDB_ERR_SERIALIZATION_FAILURE = 10
TDB_ERR_INVALID_ARGUMENT = 11
TDB_ERR_PERMISSION_DENIED = 12

_EPOCH_DATE = datetime.date(1970, 1, 1)
_EPOCH_UTC = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)


class _TdbCell(ctypes.Structure):
    _fields_ = [
        ("int_val", ctypes.c_int64),
        ("double_val", ctypes.c_double),
        ("str_val", ctypes.c_void_p),
        ("str_len", ctypes.c_size_t),
        ("type", ctypes.c_uint8),
        ("bool_val", ctypes.c_uint8),
        ("_pad", ctypes.c_uint8 * 6),
    ]


class _TdbResult(ctypes.Structure):
    _fields_ = [
        ("message", ctypes.c_char_p),
        ("columns", ctypes.POINTER(ctypes.c_char_p)),
        ("cells", ctypes.POINTER(_TdbCell)),
        ("affected_rows", ctypes.c_uint64),
        ("elapsed_ms", ctypes.c_double),
        ("num_cols", ctypes.c_size_t),
        ("num_rows", ctypes.c_size_t),
        ("ok", ctypes.c_int32),
        ("error_code", ctypes.c_int32),
        ("used_index", ctypes.c_uint8),
        ("_pad", ctypes.c_uint8 * 7),
    ]


if ctypes.sizeof(ctypes.c_void_p) == 8:
    assert ctypes.sizeof(_TdbCell) == 40, f"Unexpected _TdbCell size: {ctypes.sizeof(_TdbCell)}"
    assert (
        ctypes.sizeof(_TdbResult) == 72
    ), f"Unexpected _TdbResult size: {ctypes.sizeof(_TdbResult)}"


def _map_error(code: int, message: str) -> DatabaseError:
    if code in (
        TDB_ERR_IO,
        TDB_ERR_TX_ABORTED,
        TDB_ERR_DEADLOCK,
        TDB_ERR_SERIALIZATION_FAILURE,
        TDB_ERR_PERMISSION_DENIED,
    ):
        return OperationalError(message)
    if code in (TDB_ERR_DUPLICATE_KEY, TDB_ERR_CONSTRAINT_VIOLATION):
        return IntegrityError(message)
    if code in (TDB_ERR_SYNTAX, TDB_ERR_SEMANTIC):
        return ProgrammingError(message)
    if code == TDB_ERR_INVALID_ARGUMENT:
        return DataError(message)
    if code == TDB_ERR_OUT_OF_MEMORY:
        return InternalError(message)
    return DatabaseError(message)


def _map_status_error(status: int, message: str) -> DatabaseError:
    # encode_status_error() in c_api.cpp returns static_cast<int32_t>(code) + 1.
    return _map_error(status - 1, message)


def _candidate_lib_names() -> tuple[str, ...]:
    if sys.platform == "darwin":
        return ("libtdb.dylib", "libtinydb.dylib")
    if sys.platform == "win32":
        return ("tdb.dll", "tinydb.dll")
    return ("libtdb.so", "libtinydb.so")


def normalize_local_path(raw_path: str | os.PathLike[str]) -> pathlib.Path:
    """Normalize a local database path or ``file://`` URI into a ``Path``."""
    text = os.fspath(raw_path).strip()
    if not text:
        raise InterfaceError("Database path must not be empty.")
    if text.lower().startswith("file://"):
        parsed = urllib.parse.urlparse(text)
        if parsed.netloc not in ("", "localhost"):
            raise InterfaceError(f"Unsupported file URI host: {parsed.netloc!r}")
        text = urllib.request.url2pathname(parsed.path)
        if not text:
            raise InterfaceError("Database path must not be empty.")
    return pathlib.Path(text).expanduser()


def find_native_library(lib_path: str | os.PathLike[str] | None = None) -> pathlib.Path:
    """Locate the TDB native shared library (``libtdb`` / ``libtinydb``)."""
    if lib_path is not None:
        explicit = pathlib.Path(os.fspath(lib_path)).expanduser()
        if not explicit.is_file():
            raise OperationalError(f"Specified TDB native library not found: {explicit}")
        return explicit

    env_path = os.environ.get("TDB_LIB_PATH", "").strip()
    if env_path:
        candidate = pathlib.Path(env_path).expanduser()
        if not candidate.is_file():
            raise OperationalError(f"TDB_LIB_PATH does not exist: {candidate}")
        return candidate

    names = _candidate_lib_names()
    search_dirs: list[pathlib.Path] = []

    # 1. Sibling of the installed `tdb` CLI binary (e.g. dist/bin/tdb -> dist/lib/libtdb.dylib)
    tdb_bin = shutil.which("tdb")
    if tdb_bin:
        resolved_bin_dir = pathlib.Path(tdb_bin).resolve().parent
        search_dirs.append(resolved_bin_dir.parent / "lib")
        search_dirs.append(resolved_bin_dir)

    # 2. Bundled inside the Python package (if present)
    pkg_dir = pathlib.Path(__file__).resolve().parent
    search_dirs.append(pkg_dir / "lib")
    search_dirs.append(pkg_dir)

    # 3. Repository layout relative to sdk/python/tdb-client/src/tdb_client/local.py
    parents = pkg_dir.parents
    if len(parents) >= 5:
        repo_root = parents[4]
        search_dirs.extend(
            [
                repo_root / "dist" / "lib",
                repo_root / "build" / "release",
                repo_root / "build",
                repo_root / "cmake-build-debug",
            ]
        )

    # 4. Standard system and user install prefixes
    search_dirs.extend(
        [
            pathlib.Path.home() / ".local" / "lib",
            pathlib.Path("/usr/local/lib"),
            pathlib.Path("/opt/homebrew/lib"),
            pathlib.Path("/usr/lib"),
        ]
    )

    seen: set[pathlib.Path] = set()
    for directory in search_dirs:
        try:
            key = directory.resolve()
        except OSError:
            continue
        if key in seen:
            continue
        seen.add(key)
        for name in names:
            candidate = key / name
            if candidate.is_file():
                return candidate

    # 5. Dynamic linker lookup fallback
    for stem in ("tdb", "tinydb"):
        found = ctypes.util.find_library(stem)
        if found:
            found_path = pathlib.Path(found)
            if found_path.is_file():
                return found_path

    raise OperationalError(
        "Could not locate the TDB native shared library "
        f"({', '.join(names)}). Set TDB_LIB_PATH or pass lib_path=... "
        "to open local .db files."
    )


class _NativeLibrary:
    """Thin ctypes binding over include/tdb/c_api.h (ABI v5)."""

    def __init__(self, path: pathlib.Path) -> None:
        try:
            lib = ctypes.CDLL(str(path))
        except OSError as exc:
            raise OperationalError(f"Failed to load TDB native library {path}: {exc}") from exc

        lib.tdb_abi_version.argtypes = []
        lib.tdb_abi_version.restype = ctypes.c_uint32

        abi = int(lib.tdb_abi_version())
        if abi != EXPECTED_ABI_VERSION:
            raise OperationalError(
                f"Incompatible TDB native library ABI at {path}: "
                f"expected v{EXPECTED_ABI_VERSION}, got v{abi}."
            )

        lib.tdb_open_encrypted.argtypes = [
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_open_encrypted.restype = ctypes.c_int32

        lib.tdb_close.argtypes = [ctypes.c_void_p]
        lib.tdb_close.restype = None

        lib.tdb_checkpoint.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        lib.tdb_checkpoint.restype = ctypes.c_int32

        lib.tdb_free_result.argtypes = [ctypes.POINTER(_TdbResult)]
        lib.tdb_free_result.restype = None

        lib.tdb_free_string.argtypes = [ctypes.c_void_p]
        lib.tdb_free_string.restype = None

        lib.tdb_session_open.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_session_open.restype = ctypes.c_int32

        lib.tdb_session_close.argtypes = [ctypes.c_void_p]
        lib.tdb_session_close.restype = None

        lib.tdb_session_exec.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.tdb_session_exec.restype = ctypes.POINTER(_TdbResult)

        lib.tdb_session_in_transaction.argtypes = [ctypes.c_void_p]
        lib.tdb_session_in_transaction.restype = ctypes.c_uint8

        lib.tdb_session_prepare.argtypes = [
            ctypes.c_void_p,
            ctypes.c_char_p,
            ctypes.POINTER(ctypes.c_uint64),
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_session_prepare.restype = ctypes.c_int32

        lib.tdb_session_exec_prepared.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint64,
            ctypes.POINTER(_TdbCell),
            ctypes.c_size_t,
        ]
        lib.tdb_session_exec_prepared.restype = ctypes.POINTER(_TdbResult)

        lib.tdb_session_close_prepared.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint64,
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_session_close_prepared.restype = ctypes.c_int32

        lib.tdb_schema_json.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_schema_json.restype = ctypes.c_int32

        lib.tdb_session_authenticate.argtypes = [
            ctypes.c_void_p,
            ctypes.c_char_p,
            ctypes.c_char_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p),
        ]
        lib.tdb_session_authenticate.restype = ctypes.c_int32

        self.path = path
        self.lib = lib

    def take_c_string(self, ptr: ctypes.c_void_p, default: str = "") -> str:
        if not ptr.value:
            return default
        try:
            raw = ctypes.string_at(ptr.value)
            return raw.decode("utf-8", errors="replace")
        finally:
            self.lib.tdb_free_string(ptr)


_LIB_CACHE_LOCK = threading.Lock()
_LIB_CACHE: dict[pathlib.Path, _NativeLibrary] = {}


def _load_native_library(lib_path: str | os.PathLike[str] | None = None) -> _NativeLibrary:
    resolved = find_native_library(lib_path).resolve()
    with _LIB_CACHE_LOCK:
        cached = _LIB_CACHE.get(resolved)
        if cached is not None:
            return cached
        loaded = _NativeLibrary(resolved)
        _LIB_CACHE[resolved] = loaded
        return loaded


def _encode_param_cell(value: Any) -> tuple[_TdbCell, Any]:
    """Encode a Python value into a ``_TdbCell`` plus any buffer to keep alive."""
    cell = _TdbCell()
    if value is None:
        cell.type = TDB_TYPE_NULL
        return cell, None
    if isinstance(value, bool):
        cell.type = TDB_TYPE_BOOL
        cell.bool_val = 1 if value else 0
        return cell, None
    if isinstance(value, int):
        cell.type = TDB_TYPE_INT64
        cell.int_val = value
        return cell, None
    if isinstance(value, float):
        cell.type = TDB_TYPE_DOUBLE
        cell.double_val = value
        return cell, None
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        cell.type = TDB_TYPE_BLOB
        cell.str_len = len(raw)
        if raw:
            buf = ctypes.create_string_buffer(raw, len(raw))
            cell.str_val = ctypes.cast(buf, ctypes.c_void_p)
            return cell, buf
        return cell, None
    if isinstance(value, datetime.datetime):
        dt = (
            value.astimezone(datetime.timezone.utc)
            if value.tzinfo is not None
            else value.replace(tzinfo=datetime.timezone.utc)
        )
        delta = dt - _EPOCH_UTC
        cell.type = TDB_TYPE_TIMESTAMP
        cell.int_val = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds
        return cell, None
    if isinstance(value, datetime.date):
        cell.type = TDB_TYPE_DATE
        cell.int_val = (value - _EPOCH_DATE).days
        return cell, None
    if isinstance(value, decimal.Decimal):
        raw = str(value).encode("utf-8")
        buf = ctypes.create_string_buffer(raw, len(raw))
        cell.type = TDB_TYPE_NUMERIC
        cell.str_val = ctypes.cast(buf, ctypes.c_void_p)
        cell.str_len = len(raw)
        return cell, buf
    if isinstance(value, uuid.UUID):
        raw = str(value).encode("utf-8")
        buf = ctypes.create_string_buffer(raw, len(raw))
        cell.type = TDB_TYPE_UUID
        cell.str_val = ctypes.cast(buf, ctypes.c_void_p)
        cell.str_len = len(raw)
        return cell, buf
    if isinstance(value, (dict, list)):
        raw = json.dumps(value).encode("utf-8")
        buf = ctypes.create_string_buffer(raw, len(raw))
        cell.type = TDB_TYPE_JSON
        cell.str_val = ctypes.cast(buf, ctypes.c_void_p)
        cell.str_len = len(raw)
        return cell, buf
    raw = (value if isinstance(value, str) else str(value)).encode("utf-8")
    cell.type = TDB_TYPE_VARCHAR
    cell.str_len = len(raw)
    if raw:
        buf = ctypes.create_string_buffer(raw, len(raw))
        cell.str_val = ctypes.cast(buf, ctypes.c_void_p)
        return cell, buf
    return cell, None


def _decode_cell(cell: _TdbCell) -> Any:
    ctype = int(cell.type)
    if ctype == TDB_TYPE_NULL:
        return None
    if ctype == TDB_TYPE_INT64:
        return int(cell.int_val)
    if ctype == TDB_TYPE_DOUBLE:
        return float(cell.double_val)
    if ctype == TDB_TYPE_BOOL:
        return bool(cell.bool_val)
    if ctype == TDB_TYPE_TIMESTAMP:
        return _EPOCH_UTC + datetime.timedelta(microseconds=int(cell.int_val))
    if ctype == TDB_TYPE_DATE:
        return _EPOCH_DATE + datetime.timedelta(days=int(cell.int_val))

    if cell.str_len == 0:
        raw = b""
    elif cell.str_val:
        raw = ctypes.string_at(cell.str_val, cell.str_len)
    else:
        return None

    if ctype == TDB_TYPE_BLOB:
        return raw

    text = raw.decode("utf-8", errors="replace")
    if ctype == TDB_TYPE_VARCHAR:
        return text
    if ctype == TDB_TYPE_NUMERIC:
        return decimal.Decimal(text)
    if ctype == TDB_TYPE_UUID:
        return uuid.UUID(text)
    if ctype == TDB_TYPE_JSON:
        return json.loads(text)
    return text


def _build_param_array(parameters: Sequence[Any]) -> tuple[Any, list[Any]]:
    count = len(parameters)
    array_type = _TdbCell * count
    array = array_type()
    keepalive: list[Any] = []
    for idx, value in enumerate(parameters):
        cell, buf = _encode_param_cell(value)
        array[idx] = cell
        if buf is not None:
            keepalive.append(buf)
    return array, keepalive


def _unpack_result(
    native: _NativeLibrary, res_ptr: ctypes.POINTER(_TdbResult)
) -> tuple[bool, list[str], list[str], list[tuple[Any, ...]], int]:
    """Copy a ``tdb_result_t`` into Python values and always free the native struct."""
    if not res_ptr:
        raise InternalError("TDB engine returned a NULL result.")
    try:
        res = res_ptr.contents
        if res.ok == 0:
            msg = res.message.decode("utf-8", errors="replace") if res.message else "Query failed"
            raise _map_error(int(res.error_code), msg)

        num_cols = int(res.num_cols)
        num_rows = int(res.num_rows)
        affected = int(res.affected_rows)

        if num_cols == 0:
            return False, [], [], [], affected

        columns: list[str] = []
        for col_idx in range(num_cols):
            raw_col = res.columns[col_idx] if res.columns else None
            columns.append(raw_col.decode("utf-8", errors="replace") if raw_col else "")

        col_types = ["NULL"] * num_cols
        rows: list[tuple[Any, ...]] = []
        if num_rows > 0 and res.cells:
            for row_idx in range(num_rows):
                base = row_idx * num_cols
                row_vals: list[Any] = []
                for col_idx in range(num_cols):
                    cell = res.cells[base + col_idx]
                    if col_types[col_idx] == "NULL" and cell.type != TDB_TYPE_NULL:
                        col_types[col_idx] = _TYPE_NAMES.get(int(cell.type), "VARCHAR")
                    row_vals.append(_decode_cell(cell))
                rows.append(tuple(row_vals))

        return True, columns, col_types, rows, affected
    finally:
        native.lib.tdb_free_result(res_ptr)


def _enrich_schema_types(schema: dict[str, Any]) -> dict[str, Any]:
    """Attach canonical string ``type`` / ``keyType`` names alongside ``typeTag`` fields."""
    tables = schema.get("tables")
    if isinstance(tables, list):
        for table in tables:
            cols = table.get("columns") if isinstance(table, dict) else None
            if isinstance(cols, list):
                for col in cols:
                    if isinstance(col, dict) and "typeTag" in col and "type" not in col:
                        col["type"] = _TYPE_NAMES.get(int(col["typeTag"]), "VARCHAR")
    indexes = schema.get("indexes")
    if isinstance(indexes, list):
        for idx in indexes:
            if isinstance(idx, dict) and "keyTypeTag" in idx and "keyType" not in idx:
                idx["keyType"] = _TYPE_NAMES.get(int(idx["keyTypeTag"]), "VARCHAR")
    return schema


class LocalCursor:
    """PEP 249 cursor backed by an in-process embedded TDB session."""

    def __init__(self, connection: LocalConnection) -> None:
        self._connection = connection
        self._closed = False
        self._rows: list[tuple[Any, ...]] = []
        self._index = 0
        self.description: list[tuple[Any, ...]] | None = None
        self.rowcount: int = -1
        self.arraysize: int = 1

    def _ensure_open(self) -> None:
        if self._closed or self._connection._closed:
            raise ProgrammingError("Cursor or connection is closed.")

    def _apply_unpacked(
        self,
        is_result_set: bool,
        columns: list[str],
        col_types: list[str],
        rows: list[tuple[Any, ...]],
        affected: int,
    ) -> None:
        if is_result_set:
            self._rows = rows
            self._index = 0
            self.rowcount = len(rows)
            self.description = [
                (
                    col,
                    col_types[i] if i < len(col_types) else "VARCHAR",
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                for i, col in enumerate(columns)
            ]
        else:
            self._rows = []
            self._index = 0
            self.description = None
            self.rowcount = affected

    def execute(self, operation: str, parameters: Sequence[Any] | None = None) -> LocalCursor:
        self._ensure_open()
        if not operation or not operation.strip():
            raise ProgrammingError("SQL statement cannot be empty.")

        if parameters is None or len(parameters) == 0:
            unpacked = self._connection._exec_sql(operation)
        else:
            unpacked = self._connection._exec_prepared_once(operation, parameters)
        self._apply_unpacked(*unpacked)
        return self

    def executemany(
        self, operation: str, seq_of_parameters: Iterable[Sequence[Any]]
    ) -> LocalCursor:
        self._ensure_open()
        if not operation or not operation.strip():
            raise ProgrammingError("SQL statement cannot be empty.")

        param_batches = list(seq_of_parameters)
        if not param_batches:
            self._rows = []
            self._index = 0
            self.description = None
            self.rowcount = 0
            return self

        total = 0
        saw_count = False
        stmt_id = self._connection._prepare(operation)
        try:
            for params in param_batches:
                unpacked = self._connection._exec_prepared(stmt_id, params)
                self._apply_unpacked(*unpacked)
                if self.rowcount >= 0:
                    total += self.rowcount
                    saw_count = True
        finally:
            self._connection._close_prepared_quietly(stmt_id)

        self.rowcount = total if saw_count else -1
        return self

    def fetchone(self) -> tuple[Any, ...] | None:
        self._ensure_open()
        if self._index >= len(self._rows):
            return None
        row = self._rows[self._index]
        self._index += 1
        return row

    def fetchmany(self, size: int | None = None) -> list[tuple[Any, ...]]:
        self._ensure_open()
        count = self.arraysize if size is None else size
        if count < 0:
            raise InterfaceError("fetchmany size must be non-negative.")
        end = min(len(self._rows), self._index + count)
        batch = self._rows[self._index : end]
        self._index = end
        return batch

    def fetchall(self) -> list[tuple[Any, ...]]:
        self._ensure_open()
        batch = self._rows[self._index :]
        self._index = len(self._rows)
        return batch

    def close(self) -> None:
        self._closed = True
        self._rows = []

    def __iter__(self) -> Iterator[tuple[Any, ...]]:
        self._ensure_open()
        return self

    def __next__(self) -> tuple[Any, ...]:
        row = self.fetchone()
        if row is None:
            raise StopIteration
        return row

    def __enter__(self) -> LocalCursor:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def setinputsizes(self, sizes: Sequence[Any]) -> None:
        pass

    def setoutputsize(self, size: int, column: int | None = None) -> None:
        pass


class LocalConnection:
    """In-process PEP 249 connection to a local TDB ``.db`` file."""

    def __init__(
        self,
        path: str | os.PathLike[str],
        *,
        encryption_key: str | None = None,
        lib_path: str | os.PathLike[str] | None = None,
        user: str | None = None,
        password: str | None = None,
    ) -> None:
        db_path = normalize_local_path(path)
        native = _load_native_library(lib_path)

        self._lock = threading.RLock()
        self._native = native
        self._path = db_path
        self._handle: ctypes.c_void_p | None = None
        self._session: ctypes.c_void_p | None = None
        self._closed = False

        handle_ptr = ctypes.c_void_p()
        err_ptr = ctypes.c_void_p()
        key_bytes = encryption_key.encode("utf-8") if encryption_key else None
        status = native.lib.tdb_open_encrypted(
            str(db_path).encode("utf-8"),
            key_bytes,
            ctypes.byref(handle_ptr),
            ctypes.byref(err_ptr),
        )
        if status != 0 or not handle_ptr.value:
            msg = native.take_c_string(err_ptr, f"Failed to open database: {db_path}")
            raise _map_status_error(status, msg)
        self._handle = handle_ptr

        session_ptr = ctypes.c_void_p()
        err_ptr = ctypes.c_void_p()
        status = native.lib.tdb_session_open(
            self._handle,
            ctypes.byref(session_ptr),
            ctypes.byref(err_ptr),
        )
        if status != 0 or not session_ptr.value:
            msg = native.take_c_string(err_ptr, "Failed to open database session.")
            native.lib.tdb_close(self._handle)
            self._handle = None
            raise _map_status_error(status, msg)
        self._session = session_ptr

        if user is not None:
            role_ptr = ctypes.c_void_p()
            err_ptr = ctypes.c_void_p()
            status = native.lib.tdb_session_authenticate(
                self._session,
                user.encode("utf-8"),
                (password or "").encode("utf-8"),
                ctypes.byref(role_ptr),
                ctypes.byref(err_ptr),
            )
            native.take_c_string(role_ptr)
            if status != 0:
                msg = native.take_c_string(err_ptr, "Authentication failed.")
                self.close()
                raise _map_status_error(status, msg)

    @property
    def path(self) -> pathlib.Path:
        return self._path

    @property
    def lib_path(self) -> pathlib.Path:
        return self._native.path

    @property
    def session_id(self) -> str | None:
        return None

    @property
    def closed(self) -> bool:
        return self._closed

    def _ensure_open(self) -> None:
        if self._closed or self._handle is None or self._session is None:
            raise ProgrammingError("Connection is closed.")

    def _exec_sql(
        self, sql: str
    ) -> tuple[bool, list[str], list[str], list[tuple[Any, ...]], int]:
        with self._lock:
            self._ensure_open()
            res_ptr = self._native.lib.tdb_session_exec(self._session, sql.encode("utf-8"))
            return _unpack_result(self._native, res_ptr)

    def _prepare(self, sql: str) -> int:
        with self._lock:
            self._ensure_open()
            stmt_id = ctypes.c_uint64(0)
            param_count = ctypes.c_uint32(0)
            err_ptr = ctypes.c_void_p()
            status = self._native.lib.tdb_session_prepare(
                self._session,
                sql.encode("utf-8"),
                ctypes.byref(stmt_id),
                ctypes.byref(param_count),
                ctypes.byref(err_ptr),
            )
            if status != 0:
                msg = self._native.take_c_string(err_ptr, "Failed to prepare SQL statement.")
                raise _map_status_error(status, msg)
            return int(stmt_id.value)

    def _exec_prepared(
        self, stmt_id: int, parameters: Sequence[Any]
    ) -> tuple[bool, list[str], list[str], list[tuple[Any, ...]], int]:
        with self._lock:
            self._ensure_open()
            param_array, _keepalive = _build_param_array(parameters)
            res_ptr = self._native.lib.tdb_session_exec_prepared(
                self._session,
                ctypes.c_uint64(stmt_id),
                param_array,
                len(parameters),
            )
            return _unpack_result(self._native, res_ptr)

    def _exec_prepared_once(
        self, sql: str, parameters: Sequence[Any]
    ) -> tuple[bool, list[str], list[str], list[tuple[Any, ...]], int]:
        stmt_id = self._prepare(sql)
        try:
            return self._exec_prepared(stmt_id, parameters)
        finally:
            self._close_prepared_quietly(stmt_id)

    def _close_prepared_quietly(self, stmt_id: int) -> None:
        with self._lock:
            if self._closed or self._session is None:
                return
            err_ptr = ctypes.c_void_p()
            self._native.lib.tdb_session_close_prepared(
                self._session, ctypes.c_uint64(stmt_id), ctypes.byref(err_ptr)
            )
            if err_ptr.value:
                self._native.lib.tdb_free_string(err_ptr)

    def in_transaction(self) -> bool:
        with self._lock:
            self._ensure_open()
            return bool(self._native.lib.tdb_session_in_transaction(self._session))

    def cursor(self) -> LocalCursor:
        self._ensure_open()
        return LocalCursor(self)

    def commit(self) -> None:
        with self._lock:
            self._ensure_open()
            if self.in_transaction():
                self._exec_sql("COMMIT;")

    def rollback(self) -> None:
        with self._lock:
            self._ensure_open()
            if self.in_transaction():
                self._exec_sql("ROLLBACK;")

    def checkpoint(self) -> None:
        with self._lock:
            self._ensure_open()
            err_ptr = ctypes.c_void_p()
            status = self._native.lib.tdb_checkpoint(self._handle, ctypes.byref(err_ptr))
            if status != 0:
                msg = self._native.take_c_string(err_ptr, "Checkpoint failed.")
                raise _map_status_error(status, msg)

    def schema(self) -> dict[str, Any]:
        with self._lock:
            self._ensure_open()
            json_ptr = ctypes.c_void_p()
            err_ptr = ctypes.c_void_p()
            status = self._native.lib.tdb_schema_json(
                self._handle,
                ctypes.byref(json_ptr),
                ctypes.byref(err_ptr),
            )
            if status != 0:
                msg = self._native.take_c_string(err_ptr, "Failed to read schema metadata.")
                raise _map_status_error(status, msg)
            raw_json = self._native.take_c_string(json_ptr, "{}")
            parsed = json.loads(raw_json) if raw_json else {}
            if not isinstance(parsed, dict):
                return {}
            return _enrich_schema_types(parsed)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            session = self._session
            handle = self._handle
            self._session = None
            self._handle = None
            if session is not None:
                self._native.lib.tdb_session_close(session)
            if handle is not None:
                self._native.lib.tdb_close(handle)

    def __enter__(self) -> LocalConnection:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc_type is not None and not self._closed:
            try:
                self.rollback()
            except Exception:
                pass
        self.close()

    def __del__(self) -> None:
        try:
            if not getattr(self, "_closed", True):
                self.close()
        except Exception:
            pass
