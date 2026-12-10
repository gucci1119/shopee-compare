"""Keep a local, read-only copy of Joom orders for the portal."""

import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing
from datetime import datetime, timedelta, timezone

if __package__:
    from .joom_orders import JoomReadError, read_orders
else:
    from joom_orders import JoomReadError, read_orders


SYNC_OVERLAP = timedelta(minutes=10)


def sync_orders(database, store_id, access_token, *, opener=None):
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
        orders = read_orders(store_id, access_token, updated_from=updated_from, opener=opener)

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
                    summary = excluded.summary
                WHERE excluded.updated_at > joom_orders.updated_at
            """, records)
            connection.execute("""
                INSERT INTO joom_order_sync (store_id, cursor, last_success_at)
                VALUES (?, ?, ?)
                ON CONFLICT (store_id) DO UPDATE SET
                    cursor = excluded.cursor,
                    last_success_at = excluded.last_success_at
                WHERE excluded.cursor >= joom_order_sync.cursor
            """, (store_id, started.isoformat(timespec="microseconds"), finished))
        return {"fetched": len(orders), "finished_at": finished}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--store", required=True)
    args = parser.parse_args()
    try:
        result = sync_orders(args.database, args.store, os.environ.get("JOOM_ACCESS_TOKEN"))
    except JoomReadError as exc:
        parser.exit(1, f"{exc}\n")
    except sqlite3.Error:
        parser.exit(1, "Joom order database could not be updated.\n")
    json.dump(result, sys.stdout)
    print()


if __name__ == "__main__":
    main()
