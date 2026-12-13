import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .joom_traffic import read_traffic, record_traffic_error, sync_traffic


STORE = "joom-test"
PRODUCT = "a" * 24
DAY = "2026-12-12"


class Result:
    def __init__(self, data):
        self.payload = json.dumps({"data": data}).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self, _):
        return self.payload


class Analytics:
    def __init__(self):
        self.updated = DAY + "T05:00:00Z"
        self.requests = []

    def open(self, request, timeout):
        url = urlsplit(request.full_url)
        route = url.path.rsplit("/", 1)[1]
        query = {key: values[0] for key, values in parse_qs(url.query).items()}
        self.requests.append((route, query))
        if route == "meta":
            return Result({"updatedAt": self.updated})
        if route == "baseMetricsWithProduct":
            return Result({"items": [
                {"date": DAY + "T00:00:00+03:00", "storeId": STORE, "openCount": 7,
                 "previewCount": 12, "toCartCount": 2, "toFavoritesCount": 0, "purchaseCount": 1},
            ]})
        if query["from"] != DAY:
            return Result({"items": []})
        if query["offset"] == "0":
            return Result({"items": [{"productId": f"{i:024x}", "openCount": 0} for i in range(50)]})
        return Result({"items": [{"productId": PRODUCT, "openCount": 7, "toCartCount": 2,
                                   "toFavoritesCount": 0, "purchaseCount": 1}]})


class JoomTrafficTest(unittest.TestCase):
    def test_daily_product_paging_and_repeated_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            database = Path(tmp) / "traffic.sqlite3"
            api = Analytics()
            sync_traffic(database, STORE, "test", opener=api)
            result = read_traffic(database, STORE, 7)
            self.assertEqual(len(result["coverage"]), 7)
            self.assertEqual(len(result["daily"]), 1)
            self.assertEqual(len(result["products"]), 51)
            self.assertEqual(result["daily"][0]["favorites"], 0)
            self.assertNotIn("product_daily", result)
            product = read_traffic(database, STORE, 7, product_id=PRODUCT)
            self.assertEqual(product["product_daily"], [{
                "day": DAY, "impressions": None, "opens": 7, "favorites": 0, "carts": 2, "orders": 1,
            }])
            self.assertEqual(read_traffic(database, STORE, 7, product_id="b" * 24)["product_daily"], [])
            self.assertEqual(read_traffic(database, "different-store", 7, product_id=PRODUCT)["product_daily"], [])
            self.assertEqual(result["products"][0], {
                "product_id": PRODUCT, "impressions": None, "opens": 7, "favorites": 0,
                "carts": 2, "orders": 1,
            })
            request_count = len(api.requests)
            sync_traffic(database, STORE, "test", opener=api)
            self.assertEqual(len(api.requests), request_count + 1)
            api.updated = DAY + "T08:00:00Z"
            sync_traffic(database, STORE, "test", opener=api)
            record_traffic_error(database, STORE)
            r = read_traffic(database, STORE, 7)
            self.assertTrue(r["error"])
            self.assertEqual(r["source_updated_at"], api.updated)
            self.assertEqual(result["daily"], r["daily"])
            self.assertEqual(result["products"], r["products"])
            with closing(sqlite3.connect(database)) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM joom_traffic_coverage").fetchone()[0], 30)
