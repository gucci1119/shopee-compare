import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from . import joom_order_sync
from .joom_orders import _order_pricing, _shipment_summary


class ShippingPricingTest(unittest.TestCase):
    def test_shipping_prices_are_distinct_and_preserved_in_snapshot(self):
        order = {
            "store_id": "store-test",
            "order_id": "order-test",
            "updated_at": "2026-12-13T18:00:00+00:00",
            "status": "approved",
            "fulfillment_allowed": True,
        }
        prices = {
            "buyerGmv": "29.50",
            "joomShippingPrice": "4.50",
            "specialLogisticsPriceConditions": "merchantWillBeChargedForUsingJoomLogistics",
        }

        with TemporaryDirectory() as folder:
            database = Path(folder) / "orders.sqlite"

            def sync(pricing):
                with patch.object(joom_order_sync, "read_orders", return_value=[{**order, "pricing": pricing}]):
                    joom_order_sync.sync_orders(database, order["store_id"], "test-only")
                return joom_order_sync.read_order_snapshot(database, order["store_id"])["orders"][0]["pricing"]

            self.assertEqual(sync({"buyer_paid": "29.50"}), {"buyer_paid": "29.50"})
            expected = {
                "buyer_paid": "29.50",
                "buyer_joom_shipping": "4.50",
                "joom_shipping_condition": "merchantWillBeChargedForUsingJoomLogistics",
            }
            self.assertEqual(sync(_order_pricing(prices)), expected)
            self.assertEqual(
                sync(_order_pricing({**prices, "actualJoomShippingPrice": "0"})),
                {**expected, "joom_shipping_cost": "0"},
            )
            self.assertEqual(sync({"buyer_paid": "29.50"}), {**expected, "joom_shipping_cost": "0"})

    def test_malformed_logistics_pricing_is_omitted(self):
        self.assertEqual(_order_pricing({
            "joomShippingPrice": "4.50 USD",
            "specialLogisticsPriceConditions": "unknown",
        }), {})


class ShipmentDetailsTest(unittest.TestCase):
    def test_equal_timestamp_fills_missing_details_for_the_same_tracking_number(self):
        store = "store-test"
        order = {
            "store_id": store,
            "order_id": "order-test",
            "updated_at": "2026-12-13T18:00:00+00:00",
            "status": "shipped",
        }
        shipped_at = "2026-12-13T17:00:00+00:00"

        with TemporaryDirectory() as folder:
            database = Path(folder) / "orders.sqlite"

            def sync(incoming, **changes):
                summary = {**order, **changes, "shipment": _shipment_summary(incoming)}
                with patch.object(joom_order_sync, "read_orders", return_value=[summary]):
                    joom_order_sync.sync_orders(database, store, "test-only")
                return joom_order_sync.read_order_snapshot(database, store)["orders"][0]["shipment"]

            initial = {"trackingNumber": "TEST-1"}
            expected = {"tracking_number": "TEST-1", "provider": "", "shipped_at": None}
            self.assertEqual(sync(None), None)
            self.assertEqual(sync(initial), expected)
            self.assertEqual(sync({**initial, "trackingNumber": "OTHER", "provider": "Other"}), expected)
            self.assertEqual(sync({**initial, "provider": "Joom Logistics"}),
                             {**expected, "provider": "Joom Logistics"})
            expected.update(provider="Joom Logistics", shipped_at=shipped_at)
            self.assertEqual(sync({**initial, "shippedTimestamp": shipped_at}), expected)
            self.assertEqual(sync(None), expected)
            self.assertEqual(sync({**initial, "provider": "Other"}), expected)
            replacement = {"trackingNumber": "TEST-2", "provider": "Other"}
            self.assertEqual(sync(replacement, updated_at="2026-12-13T18:01:00+00:00"),
                             _shipment_summary(replacement))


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


class OpenOrderReconciliationTest(unittest.TestCase):
    def test_periodic_read_finds_first_order_missing_from_incremental_feed(self):
        store = "store-test"
        late_orders = []
        order = {
            "store_id": store,
            "order_id": "first-order",
            "updated_at": "2026-12-12T18:00:00+00:00",
            "status": "approved",
            "fulfillment_allowed": True,
        }

        def read_orders(_store, _token, *, updated_from=None, opener=None):
            return list(late_orders) if updated_from is None else []

        with TemporaryDirectory() as folder:
            database = Path(folder) / "orders.sqlite"
            with patch.object(joom_order_sync, "read_orders", side_effect=read_orders) as fetch:
                joom_order_sync.sync_orders(database, store, "test-only", refresh_shipping_windows=True)
                fetch.assert_called_once()
                self.assertIsNone(fetch.call_args.kwargs["updated_from"])

                late_orders.append(order)
                fetch.reset_mock()
                joom_order_sync.sync_orders(database, store, "test-only")
                fetch.assert_called_once()
                self.assertIsNotNone(fetch.call_args.kwargs["updated_from"])
                self.assertEqual(joom_order_sync.read_order_snapshot(database, store)["orders"], [])

                fetch.reset_mock()
                result = joom_order_sync.sync_orders(database, store, "test-only", refresh_shipping_windows=True)
                self.assertEqual(result["fetched"], 1)
                self.assertEqual(fetch.call_count, 2)
                self.assertEqual(joom_order_sync.read_order_snapshot(database, store)["orders"], [order])

    def test_unfulfilled_order_survives_failed_incremental_read(self):
        store = "store-test"
        order = {
            "store_id": store,
            "order_id": "first-order",
            "updated_at": "2026-12-12T18:00:00+00:00",
            "status": "approved",
            "fulfillment_allowed": True,
        }

        def broken_incremental(_store, _token, *, updated_from=None, opener=None):
            if updated_from is None:
                return [order]
            raise joom_order_sync.JoomReadError("Incremental feed unavailable")

        with TemporaryDirectory() as folder:
            database = Path(folder) / "orders.sqlite"
            with patch.object(joom_order_sync, "read_orders", return_value=[]):
                joom_order_sync.sync_orders(database, store, "test-only")
            before = joom_order_sync.read_order_snapshot(database, store)
            with patch.object(joom_order_sync, "read_orders", side_effect=broken_incremental) as failed:
                result = joom_order_sync.sync_orders(database, store, "test-only", refresh_shipping_windows=True)
                self.assertTrue(result["partial"])
                self.assertTrue(result["unfulfilled_ok"])
                self.assertEqual(result["fetched"], 1)
                lookback = next(call.kwargs["updated_from"] for call in failed.call_args_list if call.kwargs.get("updated_from"))
            partial = joom_order_sync.read_order_snapshot(database, store)
            self.assertEqual(partial, {**before, "orders": [order]})

            cancelled = {**order, "updated_at": "2026-12-12T18:10:00+00:00", "status": "cancelled", "fulfillment_allowed": False}
            with patch.object(joom_order_sync, "read_orders", return_value=[cancelled]) as retry:
                recovered = joom_order_sync.sync_orders(database, store, "test-only")
                self.assertFalse(recovered["partial"])
                self.assertEqual(retry.call_args.kwargs["updated_from"], lookback)
            self.assertEqual(joom_order_sync.read_order_snapshot(database, store)["orders"], [cancelled])


if __name__ == "__main__":
    unittest.main()
