"""Read orders for one Joom store using the official Merchant API v3."""

import argparse
import json
import os
import sys
from datetime import datetime
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


API_ORIGIN = "https://api-merchant.joom.com"
PAGE_LIMIT = 1000
RESPONSE_LIMIT = 10 * 1024 * 1024


class JoomReadError(Exception):
    pass


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_orders(store_id, access_token, *, updated_from=None, opener=None):
    """Return one complete snapshot. Supply a cursor to read changed orders."""
    if not store_id or not access_token:
        raise JoomReadError("Joom store ID and access token are required.")

    path = "/api/v3/orders/unfulfilled"
    url = API_ORIGIN + path
    if updated_from is not None:
        _parse_time(updated_from)
        path = "/api/v3/orders/multi"
        url = API_ORIGIN + path + "?" + urlencode({"updatedFrom": updated_from})

    opener = opener or build_opener(NoRedirects())
    visited = set()
    orders = {}
    while url:
        parts = urlsplit(url)
        if (
            parts.scheme != "https"
            or parts.netloc != urlsplit(API_ORIGIN).netloc
            or parts.path != path
            or parts.fragment
            or url in visited
            or len(visited) >= PAGE_LIMIT
        ):
            raise JoomReadError("Invalid Joom pagination URL or page limit reached.")
        visited.add(url)
        request = Request(
            url,
            headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
        )
        try:
            with opener.open(request, timeout=20) as response:
                content = response.read(RESPONSE_LIMIT + 1)
            if len(content) > RESPONSE_LIMIT:
                raise JoomReadError("Joom order page exceeds the response size limit.")
            page = json.loads(content)
            if page.get("error"):
                raise JoomReadError("Joom rejected the order request.")
            items = page["data"]["items"]
            next_url = page.get("paging", {}).get("next")
            if not isinstance(items, list) or (next_url is not None and not isinstance(next_url, str)):
                raise TypeError
            for item in items:
                order = _order_summary(item, store_id)
                order_id = order["order_id"]
                previous = orders.get(order_id)
                if previous is None or _parse_time(order["updated_at"]) >= _parse_time(previous["updated_at"]):
                    orders[order_id] = order
            url = urljoin(url, next_url) if next_url else None
        except HTTPError as exc:
            raise JoomReadError(f"Joom order request failed (HTTP {exc.code}).") from None
        except (URLError, TimeoutError, OSError):
            raise JoomReadError("Joom order request failed to connect or timed out.") from None
        except (AttributeError, KeyError, TypeError, ValueError):
            raise JoomReadError("Joom returned an invalid order response.") from None
    return list(orders.values())


def _parse_time(value):
    date = datetime.fromisoformat(value)
    if date.tzinfo is None:
        raise JoomReadError("Joom order timestamps must include a time zone.")
    return date


def _order_summary(item, store_id):
    if item["storeId"] != store_id:
        raise JoomReadError("Joom returned an order for another store.")
    order_id = item["id"]
    quantity = item["quantity"]
    if not isinstance(order_id, str) or not order_id or type(quantity) is not int or quantity < 1:
        raise JoomReadError("Joom returned an invalid order ID or quantity.")
    _parse_time(item["orderTimestamp"])
    _parse_time(item["updateTimestamp"])
    product = item["product"]
    prices = item["priceInfo"]
    return {
        "platform": "joom",
        "store_id": store_id,
        "order_id": order_id,
        "product_id": product["id"],
        "product_sku": product["sku"],
        "variant_id": product["variant"]["id"],
        "variant_sku": product["variant"]["sku"],
        "quantity": quantity,
        "status": item["status"],
        "fulfillment_allowed": item.get("isFulfillmentAllowed") is True,
        "ordered_at": item["orderTimestamp"],
        "updated_at": item["updateTimestamp"],
        "currency": item["currency"],
        "unit_price": prices["unitPrice"],
        "shipping_price": prices["shippingPrice"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True)
    parser.add_argument("--updated-from", help="RFC3339 timestamp for changed orders")
    parser.add_argument("--orders", action="store_true", help="Include order summaries")
    args = parser.parse_args()
    try:
        orders = read_orders(args.store, os.environ.get("JOOM_ACCESS_TOKEN"), updated_from=args.updated_from)
    except (JoomReadError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
    result = {"count": len(orders)}
    if args.orders:
        result["orders"] = orders
    json.dump(result, sys.stdout, ensure_ascii=True)
    print()


if __name__ == "__main__":
    main()
