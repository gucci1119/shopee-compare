"""Store GCS purchase records and dispatch plans alongside imported Joom orders."""

import json
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timezone

from .joom_orders import FULFILLABLE_ORDER_STATUSES


_UNCHANGED = object()

PURCHASE_TABLE = "joom_purchase_records"
DISPATCH_TABLE = "joom_dispatch_plans"
PURCHASE_SCHEMA = """
    CREATE TABLE IF NOT EXISTS joom_purchase_records (
        store_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        supplier TEXT NOT NULL,
        reference TEXT NOT NULL,
        expected_on TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ordered', 'received')),
        cost_yen INTEGER CHECK (cost_yen IS NULL OR cost_yen >= 0),
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (store_id, order_id)
    )
"""
DISPATCH_SCHEMA = """
    CREATE TABLE IF NOT EXISTS joom_dispatch_plans (
        store_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        planned_on TEXT NOT NULL,
        packed INTEGER NOT NULL CHECK (packed IN (0, 1)),
        hub_tracking TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (store_id, order_id)
    )
"""
PURCHASE_DETAILS = ("supplier", "reference", "expected_on", "status", "cost_yen")
DISPATCH_DETAILS = ("planned_on", "packed", "hub_tracking")
DETAIL_MIGRATIONS = {
    PURCHASE_TABLE: ("cost_yen", "INTEGER CHECK (cost_yen IS NULL OR cost_yen >= 0)"),
    DISPATCH_TABLE: ("hub_tracking", "TEXT NOT NULL DEFAULT ''"),
}


class JoomWorkConflict(ValueError):
    """A stale revision or a sale whose state disallows the change."""


def read_purchases(database, store_id):
    return _read_records(database, store_id, PURCHASE_TABLE, PURCHASE_SCHEMA, PURCHASE_DETAILS)


def read_dispatch_plans(database, store_id):
    rows = _read_records(database, store_id, DISPATCH_TABLE, DISPATCH_SCHEMA, DISPATCH_DETAILS)
    return [{**row, "packed": bool(row["packed"])} for row in rows]


def save_purchase(database, store_id, data):
    order_id, revision = _order_revision(data, PURCHASE_DETAILS[:-1], optional=("cost_yen",))
    supplier, reference, expected_on, status = (data[key] for key in PURCHASE_DETAILS[:-1])
    cost_yen = data.get("cost_yen", _UNCHANGED)
    if cost_yen is not _UNCHANGED and cost_yen is not None:
        if type(cost_yen) is not int or not 0 <= cost_yen <= 999_999_999:
            raise ValueError("Use a nonnegative purchase cost in whole yen")
    if not all(isinstance(value, str) for value in (supplier, reference, status)):
        raise ValueError("Invalid purchase value")
    supplier, reference = supplier.strip(), reference.strip()
    if not 0 < len(supplier) <= 80 or not 0 < len(reference) <= 100:
        raise ValueError("Supplier and order reference are required")
    if not supplier.isprintable() or not reference.isprintable() or status not in ("ordered", "received"):
        raise ValueError("Invalid purchase value")
    _validate_date(expected_on)
    return _save_record(
        database, store_id, order_id, revision, PURCHASE_TABLE, PURCHASE_SCHEMA, PURCHASE_DETAILS,
        (supplier, reference, expected_on, status, cost_yen),
    )


def save_dispatch_plan(database, store_id, data):
    order_id, revision = _order_revision(data, DISPATCH_DETAILS[:-1], optional=("hub_tracking",))
    planned_on, packed = (data[key] for key in DISPATCH_DETAILS[:-1])
    _validate_date(planned_on)
    if type(packed) is not bool:
        raise ValueError("Invalid packing status")
    hub_tracking = data.get("hub_tracking", _UNCHANGED)
    if hub_tracking is not _UNCHANGED:
        if not isinstance(hub_tracking, str) or len(hub_tracking) > 100 or (
            hub_tracking and not hub_tracking.isprintable()
        ):
            raise ValueError("Invalid hub tracking number")
        hub_tracking = hub_tracking.strip()
    row = _save_record(
        database, store_id, order_id, revision, DISPATCH_TABLE, DISPATCH_SCHEMA, DISPATCH_DETAILS,
        (planned_on, packed, hub_tracking),
    )
    return {**row, "packed": bool(row["packed"])}


def _record_fields(detail_fields):
    return ("order_id", *detail_fields, "revision", "updated_at")


def _ensure_schema(connection, table, schema):
    connection.execute(schema)
    column_name, column_type = DETAIL_MIGRATIONS[table]
    table_info = f"PRAGMA table_info({table})"
    if any(column[1] == column_name for column in connection.execute(table_info)):
        return
    # Recheck after taking the write lock because another request may have migrated the table.
    if not connection.in_transaction:
        connection.execute("BEGIN IMMEDIATE")
    if not any(column[1] == column_name for column in connection.execute(table_info)):
        connection.execute(f"ALTER TABLE {table} ADD COLUMN {column_name} {column_type}")


def _read_records(database, store_id, table, schema, detail_fields):
    columns = ", ".join(_record_fields(detail_fields))
    with closing(sqlite3.connect(database, timeout=10)) as connection, connection:
        _ensure_schema(connection, table, schema)
        connection.row_factory = sqlite3.Row
        return [dict(row) for row in connection.execute(
            f"SELECT {columns} FROM {table} WHERE store_id = ? ORDER BY order_id",
            (store_id,),
        )]


def _save_record(database, store_id, order_id, revision, table, schema, detail_fields, details):
    fields = _record_fields(detail_fields)
    with closing(sqlite3.connect(database, timeout=10)) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        _ensure_schema(connection, table, schema)
        sale = connection.execute(
            "SELECT summary FROM joom_orders WHERE store_id = ? AND order_id = ?",
            (store_id, order_id),
        ).fetchone()
        if sale is None:
            raise LookupError("Unknown Joom order")
        previous = connection.execute(
            f"SELECT {', '.join(fields[1:])} FROM {table} WHERE store_id = ? AND order_id = ?",
            (store_id, order_id),
        ).fetchone()
        if details[-1] is _UNCHANGED:
            default = None if table == PURCHASE_TABLE else ""
            details = (*details[:-1], previous[-3] if previous else default)
        if previous and previous[:-2] == details:
            return dict(zip(fields, (order_id, *previous)))
        actual_revision = previous[-2] if previous else 0
        if revision != actual_revision:
            raise JoomWorkConflict("Order record changed")
        if table == DISPATCH_TABLE or not previous:
            summary = json.loads(sale[0])
            if summary.get("fulfillment_allowed") is not True or summary.get("status") not in FULFILLABLE_ORDER_STATUSES:
                raise JoomWorkConflict("Joom order is not eligible")
        now = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        saved = (order_id, *details, revision + 1, now)
        placeholders = ", ".join("?" for _ in range(len(saved) + 1))
        updates = ", ".join(f"{field} = excluded.{field}" for field in fields[1:])
        connection.execute(
            f"INSERT INTO {table} (store_id, {', '.join(fields)}) VALUES ({placeholders}) "
            f"ON CONFLICT (store_id, order_id) DO UPDATE SET {updates}",
            (store_id, *saved),
        )
    return dict(zip(fields, saved))


def _order_revision(data, detail_fields, optional=()):
    required = set(_record_fields(detail_fields)[:-1])
    if not isinstance(data, dict) or not required <= data.keys() <= required.union(optional):
        raise ValueError("Unexpected order record fields")
    order_id, revision = data["order_id"], data["revision"]
    if not isinstance(order_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", order_id):
        raise ValueError("Invalid order ID")
    if type(revision) is not int or not 0 <= revision < 2**53 - 1:
        raise ValueError("Invalid revision")
    return order_id, revision


def _validate_date(value):
    if not isinstance(value, str) or (value and date.fromisoformat(value).isoformat() != value):
        raise ValueError("Use an ISO calendar date")
