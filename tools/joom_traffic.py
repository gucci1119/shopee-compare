"""Collect daily Joom Sales & Traffic totals with the existing store OAuth token."""

import json
import re
import sqlite3
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from .joom_orders import API_ORIGIN, RESPONSE_LIMIT, JoomReadError, NoRedirects


MOSCOW = timezone(timedelta(hours=3))
SOURCE_ID = "baseMetricsWithProduct"
METRICS = {
    "impressions": "previewCount",
    "opens": "openCount",
    "favorites": "toFavoritesCount",
    "carts": "toCartCount",
    "orders": "purchaseCount",
}
BACKFILL_DAYS = 30
PAGE_SIZE = 50
MAX_PAGES = 250
SCHEMA = """
CREATE TABLE IF NOT EXISTS joom_traffic_day (
    store_id TEXT NOT NULL, day TEXT NOT NULL, product_id TEXT NOT NULL,
    impressions INTEGER, opens INTEGER, favorites INTEGER, carts INTEGER, orders INTEGER,
    PRIMARY KEY (store_id, day, product_id)
);
CREATE TABLE IF NOT EXISTS joom_traffic_coverage (
    store_id TEXT NOT NULL, day TEXT NOT NULL,
    PRIMARY KEY (store_id, day)
);
CREATE TABLE IF NOT EXISTS joom_traffic_status (
    store_id TEXT PRIMARY KEY, source_updated_at TEXT, last_success_at TEXT,
    last_checked_at TEXT, error INTEGER NOT NULL
);
"""


def _day(value):
    parsed = datetime.fromisoformat(value)
    return parsed.astimezone(MOSCOW).date() if parsed.tzinfo else parsed.date()


def _now():
    return datetime.now(timezone.utc).isoformat()


def _get(route, params, token, opener):
    url = f"{API_ORIGIN}/api/v3/analytics/{route}?{urlencode(params)}"
    req = Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
    try:
        with opener.open(req, timeout=20) as response:
            content = response.read(RESPONSE_LIMIT + 1)
        if len(content) > RESPONSE_LIMIT:
            raise ValueError
        data = json.loads(content)["data"]
        if not isinstance(data, dict):
            raise TypeError
        return data
    except HTTPError as exc:
        raise JoomReadError(f"Joom analytics returned HTTP {exc.code}.") from None
    except (URLError, OSError, AttributeError, KeyError, TypeError, ValueError):
        raise JoomReadError("Joom analytics could not be read.") from None


def _items(route, params, token, opener):
    items = _get(route, params, token, opener).get("items")
    if not isinstance(items, list) or any(not isinstance(row, dict) for row in items):
        raise JoomReadError("Joom returned invalid analytics rows.")
    return items


def _counts(row, store):
    if row.get("storeId") not in (None, store):
        raise JoomReadError("Joom returned analytics for another store.")
    result = tuple(row.get(key) for key in METRICS.values())
    if not any(value is not None for value in result) or any(
        value is not None and (type(value) is not int or not 0 <= value < 2**53)
        for value in result
    ):
        raise JoomReadError("Joom returned invalid traffic counts.")
    return result


def _daily_products(store, day, token, opener):
    products = {}
    for page in range(MAX_PAGES):
        rows = _items("baseMetricsWithProductSummary", {
            "storeId": store, "from": day, "to": day, "productId": "@itemize",
            "limit": PAGE_SIZE, "offset": page * PAGE_SIZE,
            "orderBy": "purchaseCount", "order": "desc",
        }, token, opener)
        for row in rows:
            product = row.get("productId")
            if not isinstance(product, str) or not re.fullmatch(r"[a-fA-F0-9]{24}", product):
                raise JoomReadError("Joom returned an invalid analytics product ID.")
            if product in products:
                raise JoomReadError("Joom repeated a product in analytics pagination.")
            products[product] = _counts(row, store)
        if len(rows) < PAGE_SIZE:
            return [(store, day, product, *counts) for product, counts in products.items()]
    raise JoomReadError("Joom analytics exceeded the page limit.")


def _connect(database):
    connection = sqlite3.connect(database, timeout=15)
    try:
        connection.row_factory = sqlite3.Row
        connection.executescript(SCHEMA)
    except Exception:
        connection.close()
        raise
    return connection


def record_traffic_error(database, store):
    with closing(_connect(database)) as db, db:
        db.execute(
            """INSERT INTO joom_traffic_status (store_id, last_checked_at, error) VALUES (?, ?, 1)
               ON CONFLICT (store_id) DO UPDATE SET last_checked_at=excluded.last_checked_at, error=1""",
            (store, _now()),
        )


def sync_traffic(database, store, token, *, opener=None):
    opener = opener or build_opener(NoRedirects())
    updated = _get("meta", {"sourceId": SOURCE_ID}, token, opener).get("updatedAt")
    try:
        source_day = _day(updated)
    except (TypeError, ValueError):
        raise JoomReadError("Joom returned an invalid analytics update date.") from None
    with closing(_connect(database)) as db:
        status = db.execute("SELECT * FROM joom_traffic_status WHERE store_id=?", (store,)).fetchone()
        if status and status["source_updated_at"] == updated:
            with db:
                db.execute("UPDATE joom_traffic_status SET last_checked_at=?, error=0 WHERE store_id=?",
                           (_now(), store))
            return
        start = (source_day - timedelta(days=BACKFILL_DAYS - 1)).isoformat()
        end = source_day.isoformat()
        known = {row[0] for row in db.execute(
            "SELECT day FROM joom_traffic_coverage WHERE store_id=? AND day BETWEEN ? AND ?",
            (store, start, end),
        )}
        recent = (source_day - timedelta(days=2)).isoformat()
        days = [(source_day - timedelta(days=i)).isoformat() for i in range(BACKFILL_DAYS)]
        wanted = {day for day in days if day not in known or day >= recent}
        totals = {}
        for row in _items(SOURCE_ID, {"storeId": store, "from": min(wanted), "to": end}, token, opener):
            try:
                day = _day(row["date"]).isoformat()
            except (KeyError, TypeError, ValueError):
                raise JoomReadError("Joom returned an invalid daily traffic date.") from None
            if day in wanted:
                if day in totals:
                    raise JoomReadError("Joom repeated a day in store analytics.")
                totals[day] = (store, day, "", *_counts(row, store))

        for day in sorted(wanted, reverse=True):
            records = _daily_products(store, day, token, opener)
            if day in totals:
                records.append(totals[day])
            with db:
                db.execute("DELETE FROM joom_traffic_day WHERE store_id=? AND day=?", (store, day))
                db.executemany("INSERT INTO joom_traffic_day VALUES (?, ?, ?, ?, ?, ?, ?, ?)", records)
                db.execute("INSERT OR IGNORE INTO joom_traffic_coverage VALUES (?, ?)", (store, day))
        checked = _now()
        with db:
            db.execute(
                """INSERT INTO joom_traffic_status VALUES (?, ?, ?, ?, 0)
                   ON CONFLICT (store_id) DO UPDATE SET source_updated_at=excluded.source_updated_at,
                     last_success_at=excluded.last_success_at, last_checked_at=excluded.last_checked_at, error=0""",
                (store, updated, checked, checked),
            )


def read_traffic(database, store, days, *, product_id=None):
    with closing(_connect(database)) as db:
        db.execute("BEGIN")
        status = db.execute("SELECT * FROM joom_traffic_status WHERE store_id=?", (store,)).fetchone()
        newest = db.execute("SELECT MAX(day) FROM joom_traffic_coverage WHERE store_id=?", (store,)).fetchone()[0]
        end = date.fromisoformat(newest) if newest else datetime.now(MOSCOW).date()
        start = end - timedelta(days=days - 1)
        params = (store, start.isoformat(), end.isoformat())
        coverage = [row[0] for row in db.execute(
            "SELECT day FROM joom_traffic_coverage WHERE store_id=? AND day BETWEEN ? AND ? ORDER BY day",
            params,
        )]
        daily = [dict(row) for row in db.execute(
            """SELECT day, impressions, opens, favorites, carts, orders FROM joom_traffic_day
               WHERE store_id=? AND day BETWEEN ? AND ? AND product_id='' ORDER BY day""", params,
        )]
        products = [dict(row) for row in db.execute(
            """SELECT product_id, SUM(impressions) AS impressions, SUM(opens) AS opens,
                      SUM(favorites) AS favorites, SUM(carts) AS carts, SUM(orders) AS orders
               FROM joom_traffic_day WHERE store_id=? AND day BETWEEN ? AND ? AND product_id<>''
               GROUP BY product_id ORDER BY opens DESC, carts DESC, favorites DESC, product_id""", params,
        )]
        product_daily = None
        if product_id is not None:
            rows = db.execute(
                """SELECT day, impressions, opens, favorites, carts, orders FROM joom_traffic_day
                   WHERE store_id=? AND day BETWEEN ? AND ? AND product_id=? ORDER BY day""",
                (*params, product_id),
            )
            product_daily = [dict(row) for row in rows]
    return {
        **({"product_daily": product_daily} if product_daily is not None else {}),
        "source_updated_at": status["source_updated_at"] if status else None,
        "last_success_at": status["last_success_at"] if status else None,
        "last_checked_at": status["last_checked_at"] if status else None,
        "error": bool(status and status["error"]),
        "coverage": coverage,
        "daily": daily,
        "products": products,
    }
