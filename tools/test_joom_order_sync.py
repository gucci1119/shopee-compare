import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from . import joom_order_sync


class WarehouseDispatchTest(unittest.TestCase):
    def test_equal_timestamp_retains_warehouse_assignment(self):
        store = "store-test"
        seller_order = {
            "store_id": store,
            "order_id": "order-test",
            "updated_at": "2026-12-12T18:00:00+00:00",
            "status": "approved",
            "fulfillment_allowed": True,
            "shipping_options": {"type": "onlineOnly", "warehouse_fulfillment": False},
            "shipment": {"tracking_number": "TEST-1"},
            "pricing": {"order_price": "10"},
            "ship_window": None,
        }
        warehouse_order = {
            **seller_order,
            "fulfillment_allowed": False,
            "shipping_options": {"type": None, "warehouse_fulfillment": True},
            "shipment": None,
            "pricing": None,
        }
        later_seller_order = {**seller_order, "updated_at": "2026-12-12T18:05:00+00:00"}

        with TemporaryDirectory() as folder:
            database = Path(folder) / "orders.sqlite"

            def sync(summary):
                with patch.object(joom_order_sync, "read_orders", return_value=[summary]):
                    joom_order_sync.sync_orders(database, store, "test-only")
                snapshot = joom_order_sync.read_order_snapshot(database, store)
                self.assertEqual(len(snapshot["orders"]), 1)
                return snapshot["orders"][0]

            self.assertTrue(sync(seller_order)["fulfillment_allowed"])
            for summary in (warehouse_order, seller_order):
                order = sync(summary)
                self.assertFalse(order["fulfillment_allowed"])
                self.assertEqual(
                    order["shipping_options"], {"type": "onlineOnly", "warehouse_fulfillment": True}
                )
                self.assertEqual(order["pricing"], seller_order["pricing"])
                self.assertEqual(order["shipment"], seller_order["shipment"])
            self.assertTrue(sync(later_seller_order)["fulfillment_allowed"])


if __name__ == "__main__":
    unittest.main()
