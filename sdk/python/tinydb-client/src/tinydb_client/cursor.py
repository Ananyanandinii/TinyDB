"""PEP 249 (DB-API 2.0) Cursor implementation."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Iterable, Iterator, Sequence

from .errors import InterfaceError, ProgrammingError
from .types import decode_cell, encode_param, type_code_for_name

if TYPE_CHECKING:
    from .connection import Connection


class Cursor:
    """Database cursor supporting parameterized execution and result iteration."""

    def __init__(self, connection: Connection) -> None:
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

    def execute(self, operation: str, parameters: Sequence[Any] | None = None) -> Cursor:
        self._ensure_open()
        if not operation or not operation.strip():
            raise ProgrammingError("SQL statement cannot be empty.")

        encoded_params = [encode_param(p) for p in parameters] if parameters is not None else []
        data = self._connection._execute_sql(operation, encoded_params)

        kind = data.get("kind")
        if kind == "result_set":
            columns: list[str] = list(data.get("columns") or [])
            col_types: list[str] = list(data.get("columnTypes") or [])
            raw_cells = data.get("cells")
            if raw_cells is not None:
                self._rows = [tuple(decode_cell(c) for c in row) for row in raw_cells]
            else:
                raw_rows = data.get("rows") or []
                self._rows = [tuple(row) for row in raw_rows]
            self._index = 0
            self.rowcount = len(self._rows)
            self.description = [
                (
                    col,
                    type_code_for_name(col_types[i] if i < len(col_types) else "VARCHAR"),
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
            affected = data.get("affectedRows")
            self.rowcount = int(affected) if affected is not None else -1
        return self

    def executemany(
        self, operation: str, seq_of_parameters: Iterable[Sequence[Any]]
    ) -> Cursor:
        self._ensure_open()
        total = 0
        saw_count = False
        for params in seq_of_parameters:
            self.execute(operation, params)
            if self.rowcount >= 0:
                total += self.rowcount
                saw_count = True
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

    def __enter__(self) -> Cursor:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def setinputsizes(self, sizes: Sequence[Any]) -> None:
        pass

    def setoutputsize(self, size: int, column: int | None = None) -> None:
        pass
