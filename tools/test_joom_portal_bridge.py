import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import patch

from . import joom_portal_bridge as bridge
from .joom_orders import JoomReadError


class JoomPortalSnapshotTests(unittest.TestCase):
    def test_order_refresh_finishes_while_product_refresh_is_waiting(self):
        store = bridge.StoreSnapshot(Path("."), "test-store")
        catalog_started = Event()
        release_catalog = Event()
        order = {"order_id": "first-order"}
        product = {"product_id": "first-product"}

        def read_catalog(*_args):
            catalog_started.set()
            if not release_catalog.wait(timeout=5):
                raise TimeoutError("test catalog was never released")
            return [product]

        with (patch.object(store, "_access_token", return_value="test-token"),
              patch.object(bridge, "read_products", side_effect=read_catalog) as fetch_products,
              patch.object(bridge, "sync_orders") as sync_orders,
              patch.object(bridge, "read_order_snapshot", return_value={"orders": [order], "last_success_at": "now"}),
              ThreadPoolExecutor(max_workers=2) as pool):
            waiting = pool.submit(store.products_snapshot)
            try:
                self.assertTrue(catalog_started.wait(timeout=2))
                snapshot = pool.submit(store.orders_snapshot).result(timeout=2)
                self.assertEqual(snapshot["orders"]["orders"], [order])
                self.assertNotIn("products", snapshot)
                self.assertTrue(snapshot["shipping_label_pdf"])
                self.assertFalse(waiting.done())
                self.assertIs(store.orders_snapshot(), snapshot)
                sync_orders.assert_called_once()
            finally:
                release_catalog.set()
            catalog = waiting.result(timeout=2)
            self.assertEqual(catalog["products"]["products"], [product])
            self.assertIs(store.products_snapshot(), catalog)
            fetch_products.assert_called_once()

    def test_product_failure_keeps_successful_catalog_and_order_status(self):
        store = bridge.StoreSnapshot(Path("."), "test-store")
        product = {"product_id": "first-product"}
        order = {"order_id": "first-order"}
        with (patch.object(store, "_access_token", return_value="test-token"),
              patch.object(bridge, "read_products", side_effect=[[product], JoomReadError()]),
              patch.object(bridge, "sync_orders"),
              patch.object(bridge, "read_order_snapshot", return_value={"orders": [order], "last_success_at": "now"})):
            initial = store.products_snapshot()["products"]
            store.next_products_read = 0
            stale = store.products_snapshot()["products"]
            orders = store.orders_snapshot()["orders"]

        self.assertEqual(stale["last_success_at"], initial["last_success_at"])
        self.assertEqual(stale["products"], [product])
        self.assertTrue(stale["error"])
        self.assertFalse(orders["error"])
        self.assertEqual(orders["orders"], [order])
