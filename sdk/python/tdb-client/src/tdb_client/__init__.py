"""Pure-Python PEP 249 (DB-API 2.0) client for local and remote TDB databases."""

from __future__ import annotations

import os
from typing import overload

from .connection import Connection
from .cursor import Cursor
from .errors import (
    DatabaseError,
    DataError,
    Error,
    IntegrityError,
    InterfaceError,
    InternalError,
    NotSupportedError,
    OperationalError,
    ProgrammingError,
    Warning,
)
from .local import LocalConnection, LocalCursor, find_native_library

apilevel = "2.0"
threadsafety = 1
paramstyle = "qmark"


def _is_remote_url(value: str) -> bool:
    lower = value.strip().lower()
    return lower.startswith("http://") or lower.startswith("https://")


def open_local(
    path: str | os.PathLike[str],
    *,
    encryption_key: str | None = None,
    lib_path: str | os.PathLike[str] | None = None,
    user: str | None = None,
    password: str | None = None,
) -> LocalConnection:
    """Open or create a local TDB ``.db`` file in-process via the native library."""
    return LocalConnection(
        path=path,
        encryption_key=encryption_key,
        lib_path=lib_path,
        user=user,
        password=password,
    )


@overload
def connect(
    url: str,
    db: str,
    token: str | None = ...,
    timeout: float = ...,
) -> Connection: ...


@overload
def connect(
    url: str | os.PathLike[str],
    db: None = ...,
    *,
    encryption_key: str | None = ...,
    lib_path: str | os.PathLike[str] | None = ...,
    user: str | None = ...,
    password: str | None = ...,
) -> LocalConnection: ...


@overload
def connect(
    url: None = ...,
    db: str | os.PathLike[str] | None = ...,
    *,
    path: str | os.PathLike[str] | None = ...,
    encryption_key: str | None = ...,
    lib_path: str | os.PathLike[str] | None = ...,
    user: str | None = ...,
    password: str | None = ...,
) -> LocalConnection: ...


def connect(
    url: str | os.PathLike[str] | None = None,
    db: str | os.PathLike[str] | None = None,
    token: str | None = None,
    timeout: float = 30.0,
    *,
    path: str | os.PathLike[str] | None = None,
    encryption_key: str | None = None,
    lib_path: str | os.PathLike[str] | None = None,
    user: str | None = None,
    password: str | None = None,
) -> Connection | LocalConnection:
    """Open a DB-API 2.0 connection to a remote TDB server or local ``.db`` file.

    Examples:
        Remote (HTTPS + PAT):
            ``tdb_client.connect("https://tdb-studio.web.app", db="app.db")``
        Local file (in-process via ``libtdb``):
            ``tdb_client.connect("vlyxir.db")``
            ``tdb_client.connect(path="vlyxir.db")``
            ``tdb_client.open_local("vlyxir.db")``
    """
    if path is not None:
        return open_local(
            path,
            encryption_key=encryption_key,
            lib_path=lib_path,
            user=user,
            password=password,
        )

    if url is None:
        if db is None:
            raise InterfaceError("Provide a server URL, database name, or local file path.")
        return open_local(
            db,
            encryption_key=encryption_key,
            lib_path=lib_path,
            user=user,
            password=password,
        )

    if isinstance(url, os.PathLike):
        if db is not None or token is not None:
            raise InterfaceError("Cannot combine a local PathLike with remote db/token arguments.")
        return open_local(
            url,
            encryption_key=encryption_key,
            lib_path=lib_path,
            user=user,
            password=password,
        )

    if url.strip() and not _is_remote_url(url) and db is None and token is None:
        return open_local(
            url,
            encryption_key=encryption_key,
            lib_path=lib_path,
            user=user,
            password=password,
        )

    return Connection(
        url=url,
        db="" if db is None else os.fspath(db),
        token=token,
        timeout=timeout,
    )


__all__ = [
    "apilevel",
    "threadsafety",
    "paramstyle",
    "connect",
    "open_local",
    "find_native_library",
    "Connection",
    "Cursor",
    "LocalConnection",
    "LocalCursor",
    "Error",
    "Warning",
    "InterfaceError",
    "DatabaseError",
    "DataError",
    "OperationalError",
    "IntegrityError",
    "InternalError",
    "ProgrammingError",
    "NotSupportedError",
]
