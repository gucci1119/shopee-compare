"""Keep internal purchase references separate from the Joom order import."""

import json
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timezone


SCHEMA = """
    CREATE TABLE IF NOT EXISTS joom_purchase_records (
        store_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        supplier TEXT NOT NULL,
        reference TEXT NOT NULL,
        expected_on TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ordered', 'received')),
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (store_id, order_id)
    )
"""
FIELDS = ("order_id", "supplier", "reference", "expected_on", "status", "revision", "updated_at")


class PurchaseRecordConflict(ValueError):
    """A stale revision or a sale no longer eligible for a first purchase record."""


def read_purchases(database, store_id):
    with closing(sqlite3.connect(database, timeout=10)) as connection:
        connection.execute(SCHEMA)
        connection.row_factory = sqlite3.Row
        return [dict(row) for row in connection.execute(
            f"SELECT {', '.join(FIELDS)} FROM joom_purchase_records WHERE store_id = ? ORDER BY order_id",
            (store_id,),
        )]


def save_purchase(database, store_id, data):
    order_id, supplier, reference, expected_on, status, revision = _validated_purchase(data)
    details = (supplier, reference, expected_on, status)
    with closing(sqlite3.connect(database, timeout=10)) as connection, connection:
        connection.execute(SCHEMA)
        connection.execute("BEGIN IMMEDIATE")
        sale = connection.execute(
            "SELECT summary FROM joom_orders WHERE store_id = ? AND order_id = ?",
            (store_id, order_id),
        ).fetchone()
        if sale is None:
            raise LookupError("Unknown Joom order")
        previous = connection.execute(
            "SELECT supplier, reference, expected_on, status, revision, updated_at "
            "FROM joom_purchase_records WHERE store_id = ? AND order_id = ?",
            (store_id, order_id),
        ).fetchone()
        if previous and previous[:4] == details:
            return dict(zip(FIELDS, (order_id, *previous)))
        if previous and revision != previous[4]:
            raise PurchaseRecordConflict("Purchase record changed")
        if not previous and (revision != 0 or json.loads(sale[0]).get("fulfillment_allowed") is not True):
            raise PurchaseRecordConflict("Joom order is not eligible")
        now = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        next_revision = revision + 1
        connection.execute("""
            INSERT INTO joom_purchase_records
                (store_id, order_id, supplier, reference, expected_on, status, revision, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (store_id, order_id) DO UPDATE SET
                supplier = excluded.supplier, reference = excluded.reference,
                expected_on = excluded.expected_on, status = excluded.status,
                revision = excluded.revision, updated_at = excluded.updated_at
        """, (store_id, order_id, *details, next_revision, now))
    return dict(zip(FIELDS, (order_id, *details, next_revision, now)))


def _validated_purchase(data):
    if not isinstance(data, dict) or set(data) != set(FIELDS[:-1]):
        raise ValueError("Unexpected purchase fields")
    revision = data["revision"]
    if type(revision) is not int or not 0 <= revision < 2**53 - 1:
        raise ValueError("Invalid revision")
    order_id, supplier, reference, expected_on, status = [data[key] for key in FIELDS[:5]]
    if not all(isinstance(value, str) for value in (order_id, supplier, reference, expected_on, status)):
        raise ValueError("Invalid purchase value")
    supplier, reference = supplier.strip(), reference.strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", order_id):
        raise ValueError("Invalid order ID")
    if not 0 < len(supplier) <= 80 or not 0 < len(reference) <= 100:
        raise ValueError("Supplier and order reference are required")
    if any(not value.isprintable() for value in (supplier, reference)) or status not in ("ordered", "received"):
        raise ValueError("Invalid purchase value")
    if expected_on and date.fromisoformat(expected_on).isoformat() != expected_on:
        raise ValueError("Use an ISO calendar date")
    return order_id, supplier, reference, expected_on, status, revision
