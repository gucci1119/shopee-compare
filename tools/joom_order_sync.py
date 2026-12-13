"""Keep a local, read-only copy of Joom orders for the portal."""

import argparse
import json
import os
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

if __package__:
    from .joom_orders import JoomReadError, read_orders
else:
    from joom_orders import JoomReadError, read_orders


SYNC_OVERLAP = timedelta(minutes=10)


def sync_orders(database, store_id, access_token, *, opener=None, refresh_shipping_windows=False):
    """Fetch the complete result first, then commit it with the new cursor."""
    with closing(sqlite3.connect(database, timeout=15)) as connection:
        connection.executescript("""
            CREATE TABLE IF NOT EXISTS joom_orders (
                store_id TEXT NOT NULL,
                order_id TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                summary TEXT NOT NULL,
                PRIMARY KEY (store_id, order_id)
            );
            CREATE TABLE IF NOT EXISTS joom_order_sync (
                store_id TEXT PRIMARY KEY NOT NULL,
                cursor TEXT NOT NULL,
                last_success_at TEXT NOT NULL
            );
        """)
        row = connection.execute(
            "SELECT cursor FROM joom_order_sync WHERE store_id = ?", (store_id,)
        ).fetchone()
        started = datetime.now(timezone.utc)
        updated_from = (datetime.fromisoformat(row[0]) - SYNC_OVERLAP).isoformat() if row else None
        # Reconcile unfulfilled orders periodically, even with an empty local store.
        # A first order can be absent from the incremental feed, and remaining hours
        # can also change without an update to the order timestamp.
        partial = False
        unfulfilled_ok = None
        if updated_from is None or not refresh_shipping_windows:
            orders = read_orders(store_id, access_token, updated_from=updated_from, opener=opener)
            if updated_from is None:
                unfulfilled_ok = True
        else:
            with ThreadPoolExecutor(max_workers=1) as pool:
                unfulfilled = pool.submit(read_orders, store_id, access_token, opener=opener)
                try:
                    orders = read_orders(store_id, access_token, updated_from=updated_from, opener=opener)
                except JoomReadError:
                    orders = []
                    partial = True
                try:
                    orders.extend(unfulfilled.result())
                    unfulfilled_ok = True
                except JoomReadError:
                    if partial:
                        raise
                    unfulfilled_ok = False

        # Normalise offsets before comparing timestamps as SQLite text.
        records = []
        for order in orders:
            updated = datetime.fromisoformat(order["updated_at"]).astimezone(timezone.utc)
            records.append((store_id, order["order_id"], updated.isoformat(timespec="microseconds"), json.dumps(order)))
        finished = datetime.now(timezone.utc).isoformat(timespec="microseconds")
        with connection:
            connection.executemany("""
                INSERT INTO joom_orders (store_id, order_id, updated_at, summary)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (store_id, order_id) DO UPDATE SET
                    updated_at = excluded.updated_at,
                    summary = CASE WHEN excluded.updated_at = joom_orders.updated_at
                        THEN json_set(joom_orders.summary,
                            '$.shipment', json(CASE
                                WHEN json_extract(joom_orders.summary, '$.shipment.tracking_number') =
                                     json_extract(excluded.summary, '$.shipment.tracking_number')
                                THEN json_set(json_extract(joom_orders.summary, '$.shipment'),
                                    '$.provider', COALESCE(
                                        NULLIF(json_extract(joom_orders.summary, '$.shipment.provider'), ''),
                                        json_extract(excluded.summary, '$.shipment.provider'), ''),
                                    '$.shipped_at', COALESCE(
                                        json_extract(joom_orders.summary, '$.shipment.shipped_at'),
                                        json_extract(excluded.summary, '$.shipment.shipped_at')))
                                ELSE COALESCE(json_extract(joom_orders.summary, '$.shipment'),
                                              json_extract(excluded.summary, '$.shipment')) END),
                            '$.pricing', json(CASE
                                WHEN json_type(excluded.summary, '$.pricing') = 'object' THEN json_patch(
                                    json_extract(excluded.summary, '$.pricing'),
                                    COALESCE(json_extract(joom_orders.summary, '$.pricing'), '{}'))
                                ELSE json_extract(joom_orders.summary, '$.pricing') END),
                            '$.shipping_options', json(CASE
                                WHEN json_extract(excluded.summary, '$.shipping_options.warehouse_fulfillment') = 1
                                THEN json_set(COALESCE(
                                    json_extract(joom_orders.summary, '$.shipping_options'),
                                    json_extract(excluded.summary, '$.shipping_options')),
                                    '$.warehouse_fulfillment', json('true'))
                                ELSE COALESCE(
                                    json_extract(joom_orders.summary, '$.shipping_options'),
                                    json_extract(excluded.summary, '$.shipping_options')) END),
                            '$.refund_price', COALESCE(
                                json_extract(excluded.summary, '$.refund_price'),
                                json_extract(joom_orders.summary, '$.refund_price')),
                            '$.ship_window', json(CASE WHEN
                                json_extract(excluded.summary, '$.ship_window.observed_at') >
                                COALESCE(json_extract(joom_orders.summary, '$.ship_window.observed_at'), '')
                                THEN json_extract(excluded.summary, '$.ship_window')
                                ELSE json_extract(joom_orders.summary, '$.ship_window') END),
                            '$.fulfillment_allowed', json(CASE
                                WHEN json_extract(excluded.summary, '$.shipping_options.warehouse_fulfillment') = 1
                                  OR json_extract(joom_orders.summary, '$.shipping_options.warehouse_fulfillment') = 1
                                THEN 'false'
                                ELSE COALESCE(joom_orders.summary -> '$.fulfillment_allowed', 'false') END))
                        ELSE excluded.summary END
                WHERE excluded.updated_at > joom_orders.updated_at
                   OR (excluded.updated_at = joom_orders.updated_at AND (
                       (json_extract(joom_orders.summary, '$.shipment') IS NULL
                        AND json_type(excluded.summary, '$.shipment') = 'object')
                       OR (json_extract(joom_orders.summary, '$.shipment.tracking_number') =
                           json_extract(excluded.summary, '$.shipment.tracking_number')
                           AND ((NULLIF(json_extract(joom_orders.summary, '$.shipment.provider'), '') IS NULL
                                 AND NULLIF(json_extract(excluded.summary, '$.shipment.provider'), '') IS NOT NULL)
                                OR (json_extract(joom_orders.summary, '$.shipment.shipped_at') IS NULL
                                    AND json_extract(excluded.summary, '$.shipment.shipped_at') IS NOT NULL)))
                       OR EXISTS (
                           SELECT 1 FROM json_each(excluded.summary, '$.pricing') AS incoming
                           WHERE json_extract(joom_orders.summary, '$.pricing.' || incoming.key) IS NULL)
                       OR (json_extract(joom_orders.summary, '$.shipping_options') IS NULL
                           AND json_type(excluded.summary, '$.shipping_options') = 'object')
                       OR (json_extract(excluded.summary, '$.shipping_options.warehouse_fulfillment') = 1
                           AND (json_extract(joom_orders.summary, '$.shipping_options.warehouse_fulfillment') IS NOT 1
                                OR json_extract(joom_orders.summary, '$.fulfillment_allowed') = 1))
                       OR (json_extract(excluded.summary, '$.refund_price') IS NOT NULL AND
                           json_extract(excluded.summary, '$.refund_price') IS NOT json_extract(joom_orders.summary, '$.refund_price'))
                       OR json_extract(excluded.summary, '$.ship_window.observed_at') >
                          COALESCE(json_extract(joom_orders.summary, '$.ship_window.observed_at'), '')))
            """, records)
            # Preserve the differential checkpoint until the differential feed is read successfully.
            if not partial:
                connection.execute("""
                    INSERT INTO joom_order_sync (store_id, cursor, last_success_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT (store_id) DO UPDATE SET
                        cursor = excluded.cursor,
                        last_success_at = excluded.last_success_at
                    WHERE excluded.cursor >= joom_order_sync.cursor
                """, (store_id, started.isoformat(timespec="microseconds"), finished))
        return {"fetched": len({order["order_id"] for order in orders}), "finished_at": finished,
                "partial": partial, "unfulfilled_ok": unfulfilled_ok}


def read_order_snapshot(database, store_id):
    """Read the latest committed status and matching orders together."""
    path = Path(database).resolve()
    if not path.exists():
        return {"last_success_at": None, "orders": []}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        connection.execute("BEGIN")
        checkpoint = connection.execute(
            "SELECT last_success_at FROM joom_order_sync WHERE store_id = ?", (store_id,)
        ).fetchone()
        if checkpoint is None:
            return {"last_success_at": None, "orders": []}
        records = connection.execute("""
            SELECT summary FROM joom_orders WHERE store_id = ?
            ORDER BY updated_at DESC, order_id
        """, (store_id,))
        return {"last_success_at": checkpoint[0], "orders": [json.loads(record[0]) for record in records]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--store", required=True)
    parser.add_argument("--read", action="store_true", help="Read only the last committed local snapshot")
    args = parser.parse_args()
    try:
        if args.read:
            result = read_order_snapshot(args.database, args.store)
        else:
            result = sync_orders(args.database, args.store, os.environ.get("JOOM_ACCESS_TOKEN"))
    except JoomReadError as exc:
        parser.exit(1, f"{exc}\n")
    except sqlite3.Error:
        parser.exit(1, "Joom order database operation failed.\n")
    json.dump(result, sys.stdout)
    print()


if __name__ == "__main__":
    main()
