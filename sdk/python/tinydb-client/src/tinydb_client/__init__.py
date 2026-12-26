"""Pure-Python PEP 249 (DB-API 2.0) client for TinyDB."""

from __future__ import annotations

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

apilevel = "2.0"
threadsafety = 1
paramstyle = "qmark"


def connect(
    url: str,
    db: str,
    token: str | None = None,
    timeout: float = 30.0,
) -> Connection:
    """Open a DB-API 2.0 connection to a remote TinyDB database."""
    return Connection(url=url, db=db, token=token, timeout=timeout)


__all__ = [
    "apilevel",
    "threadsafety",
    "paramstyle",
    "connect",
    "Connection",
    "Cursor",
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
