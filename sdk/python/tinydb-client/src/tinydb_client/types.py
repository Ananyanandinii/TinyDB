"""Type encoding and decoding helpers for all 11 TinyDB wire data types."""

from __future__ import annotations

import datetime
import decimal
import json
import uuid
from typing import Any


def encode_param(value: Any) -> Any:
    """Normalize a Python parameter value into JSON-serializable /api/v1/query form."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float, str)):
        return value
    if isinstance(value, decimal.Decimal):
        return {"type": "NUMERIC", "value": str(value)}
    if isinstance(value, uuid.UUID):
        return {"type": "UUID", "value": str(value)}
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"type": "BLOB", "value": "0x" + bytes(value).hex()}
    if isinstance(value, datetime.datetime):
        return {"type": "TIMESTAMP", "value": value.isoformat()}
    if isinstance(value, datetime.date):
        return {"type": "DATE", "value": value.isoformat()}
    if isinstance(value, (dict, list)):
        return {"type": "JSON", "value": json.dumps(value)}
    return str(value)


def decode_cell(cell: Any) -> Any:
    """Decode a typed cell object `{"type": ..., "value": ...}` into a Python value."""
    if cell is None:
        return None
    if not isinstance(cell, dict):
        return cell

    ctype = str(cell.get("type", "NULL")).upper()
    value = cell.get("value")
    if value is None or ctype == "NULL":
        return None

    if ctype == "INT64":
        return int(value)
    if ctype == "DOUBLE":
        return float(value)
    if ctype == "VARCHAR":
        return str(value)
    if ctype == "BOOL":
        if isinstance(value, bool):
            return value
        return str(value).lower() in ("true", "1", "t", "yes")
    if ctype == "NUMERIC":
        return decimal.Decimal(str(value))
    if ctype == "UUID":
        return uuid.UUID(str(value))
    if ctype == "DATE":
        return datetime.date.fromisoformat(str(value)[:10])
    if ctype == "TIMESTAMP":
        raw = str(value)
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        return datetime.datetime.fromisoformat(raw)
    if ctype == "JSON":
        if isinstance(value, (dict, list)):
            return value
        return json.loads(str(value))
    if ctype == "BLOB":
        raw = str(value)
        if raw.startswith(("0x", "0X")):
            return bytes.fromhex(raw[2:])
        try:
            return bytes.fromhex(raw)
        except ValueError:
            import base64

            return base64.b64decode(raw)
    return value


def type_code_for_name(type_name: str) -> str:
    """Return canonical type code string for DB-API cursor.description."""
    return type_name.upper() if type_name else "VARCHAR"
