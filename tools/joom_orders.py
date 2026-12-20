"""Read orders or products for one Joom store using the official Merchant API v3."""

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


API_ORIGIN = "https://api-merchant.joom.com"
PAGE_LIMIT = 1000
RESPONSE_LIMIT = 10 * 1024 * 1024
PRODUCT_PAGE_SIZE = 250
STANDARD_PRODUCT_PAGE_SIZE = 100
FULFILLABLE_ORDER_STATUSES = ("approved", "fulfilledOnline")


class JoomReadError(Exception):
    pass


class JoomPageTooLarge(JoomReadError):
    pass


class JoomLabelUnavailable(JoomReadError):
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

    orders = {}
    for order in _iter_items(url, path, access_token, opener, "order", lambda item: _order_summary(item, store_id)):
        order_id = order["order_id"]
        previous = orders.get(order_id)
        if previous is None or _parse_time(order["updated_at"]) >= _parse_time(previous["updated_at"]):
            orders[order_id] = order
    return list(orders.values())


def read_products(store_id, access_token, *, updated_from=None, opener=None):
    """Read product state and purchasability for the store scoped to the token."""
    if not store_id or not access_token:
        raise JoomReadError("Joom store ID and access token are required.")
    path = "/api/v3/products/multi"
    params = {}
    if updated_from is not None:
        _parse_time(updated_from)
        params["updatedFrom"] = updated_from

    products = {}
    for product in _read_product_pages(path, params, access_token, opener, "product", lambda item: _product_summary(item, store_id)):
        product_id = product["product_id"]
        previous = products.get(product_id)
        if previous is None or _parse_time(product["updated_at"]) >= _parse_time(previous["updated_at"]):
            products[product_id] = product
    return list(products.values())


def read_front_product(store_id, sku, product_id, access_token, *, opener=None):
    """Read the exact product for a front slot without scanning the catalog."""
    if not isinstance(sku, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", sku):
        raise ValueError("Invalid Joom product SKU.")
    if product_id is not None and (
        not isinstance(product_id, str) or not re.fullmatch(r"[a-f0-9]{24}", product_id)
    ):
        raise ValueError("Invalid Joom product ID.")
    field, value = ("id", product_id) if product_id else ("sku", sku)
    request = Request(API_ORIGIN + "/api/v3/products?" + urlencode({field: value}), headers={
        "Authorization": f"Bearer {access_token}", "Accept": "application/json",
    })
    try:
        with (opener or build_opener(NoRedirects())).open(request, timeout=15) as response:
            content = response.read(RESPONSE_LIMIT + 1)
        if len(content) > RESPONSE_LIMIT:
            raise JoomReadError("Joom product exceeded the size limit.")
        envelope = json.loads(content)
        item = envelope.get("data")
        if envelope.get("error") or not isinstance(item, dict):
            raise JoomReadError("Joom did not return the requested product.")
        if item.get("storeId") != store_id or (product_id and item.get("id") != product_id):
            raise LookupError("Joom product belongs to another store.")
        product = _product_summary(item, store_id)
        if sku != product["product_sku"] and not any(v["sku"] == sku for v in product["variants"]):
            raise LookupError("Joom product SKU does not match.")
        return product
    except HTTPError as error:
        if error.code == 404:
            raise LookupError("Joom product was not found.") from None
        raise JoomReadError(f"Joom product check failed (HTTP {error.code}).") from None
    except (URLError, TimeoutError, OSError, AttributeError, KeyError, TypeError, ValueError):
        raise JoomReadError("Could not verify the Joom product.") from None


def read_product_diagnostics(store_id, access_token, *, opener=None):
    """Read product issues for the authorized store from the Merchant API."""
    if not store_id or not access_token:
        raise JoomReadError("Joom store ID and access token are required.")
    path = "/api/v3/products/diagnoses/multi"
    return dict(_read_product_pages(
        path, {"locale": "en-US"}, access_token, opener, "product diagnostics",
        lambda item: _product_diagnostics(item, store_id),
    ))


def _read_product_pages(path, params, access_token, opener, resource, transform):
    def read_at_limit(limit):
        url = API_ORIGIN + path + "?" + urlencode({**params, "limit": limit})
        return list(_iter_items(url, path, access_token, opener, resource, transform))

    try:
        return read_at_limit(PRODUCT_PAGE_SIZE)
    except JoomPageTooLarge:
        return read_at_limit(STANDARD_PRODUCT_PAGE_SIZE)


def _fetch_order_resource(path, order_id, access_token, opener, mime):
    query = urlencode({"id": order_id})
    request = Request(API_ORIGIN + path + "?" + query, headers={
        "Authorization": f"Bearer {access_token}", "Accept": mime,
    })
    try:
        with opener.open(request, timeout=20) as response:
            if response.headers.get_content_type() != mime:
                raise JoomReadError("Unexpected Joom response format.")
            content = response.read(RESPONSE_LIMIT + 1)
    except (HTTPError, URLError, TimeoutError, OSError):
        raise JoomReadError("Could not retrieve the Joom order resource.") from None
    if len(content) > RESPONSE_LIMIT:
        raise JoomReadError("Joom order resource exceeds the size limit.")
    return content


def _read_order_document(order_id, access_token, opener):
    if not isinstance(order_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", order_id):
        raise ValueError("Invalid Joom order ID")
    content = _fetch_order_resource("/api/v3/orders", order_id, access_token, opener, "application/json")
    try:
        order = json.loads(content)["data"]
        if not isinstance(order, dict):
            raise ValueError
        return order
    except (ValueError, KeyError, TypeError):
        raise JoomReadError("Could not read the Joom order.") from None


def read_order_for_allocation(store_id, order_id, access_token, *, opener=None):
    """Fetch the requested order directly and return only fields needed before a stock write."""
    opener = opener or build_opener(NoRedirects())
    order = _read_order_document(order_id, access_token, opener)
    if order.get("id") != order_id or order.get("storeId") != store_id:
        raise LookupError("Joom returned a different order or store.")
    try:
        fields = _order_summary(order, store_id)
    except (ValueError, KeyError, TypeError, AttributeError):
        raise JoomReadError("Could not validate the Joom order for stock allocation.") from None
    return {key: fields[key] for key in ("store_id", "order_id", "status", "variant_sku", "quantity", "fulfillment_allowed")}


def read_shipping_label(store_id, order_id, access_token, *, opener=None):
    """Retrieve the existing online shipping label for an order in this store."""
    opener = opener or build_opener(NoRedirects())
    order = _read_order_document(order_id, access_token, opener)
    if order.get("id") != order_id or order.get("storeId") != store_id or order.get("status") != "fulfilledOnline":
        raise JoomLabelUnavailable("Order does not have an online shipping label for this store.")
    pdf = _fetch_order_resource("/api/v3/orders/shippingLabel", order_id, access_token, opener, "application/pdf")
    if not pdf.startswith(b"%PDF-"):
        raise JoomReadError("Joom did not return a PDF label.")
    return pdf


def _iter_items(url, path, access_token, opener, resource, transform):
    opener = opener or build_opener(NoRedirects())
    visited = set()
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
                raise JoomPageTooLarge(f"Joom {resource} page exceeds the response size limit.")
            page = json.loads(content)
            if page.get("error"):
                raise JoomReadError(f"Joom rejected the {resource} request.")
            items = page["data"]["items"]
            next_url = page.get("paging", {}).get("next")
            if not isinstance(items, list) or (next_url is not None and not isinstance(next_url, str)):
                raise TypeError
            for item in items:
                yield transform(item)
            url = urljoin(url, next_url) if next_url else None
        except HTTPError as exc:
            raise JoomReadError(f"Joom {resource} request failed (HTTP {exc.code}).") from None
        except (URLError, TimeoutError, OSError):
            raise JoomReadError(f"Joom {resource} request failed to connect or timed out.") from None
        except (AttributeError, KeyError, TypeError, ValueError):
            raise JoomReadError(f"Joom returned an invalid {resource} response.") from None


def _product_summary(item, store_id):
    if item.get("storeId", store_id) != store_id:
        raise JoomReadError("Joom returned a product for another store.")
    product_id = item["id"]
    enabled = item["enabled"]
    purchasable = item["hasActiveVersion"]
    variants = item["variants"]
    if not isinstance(product_id, str) or not product_id or type(enabled) is not bool or type(purchasable) is not bool or not isinstance(variants, list):
        raise JoomReadError("Joom returned an invalid product ID, availability or variants.")
    _parse_time(item["updateTimestamp"])
    return {
        "platform": "joom",
        "store_id": store_id,
        "product_id": product_id,
        "product_sku": item["sku"],
        "name": item["name"],
        "status": item["state"],
        "enabled": enabled,
        "purchasable": purchasable,
        "variant_count": len(variants),
        "variants": [_product_variant_summary(variant) for variant in variants if isinstance(variant, dict)],
        "updated_at": item["updateTimestamp"],
    }


def _product_variant_summary(variant):
    currency = variant.get("currency")
    if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
        currency = None
    result = {
        "currency": currency,
        "price": _money_amount(variant.get("price")),
        "shipping_price": _money_amount(variant.get("shippingPrice")),
    }
    for name in ("sku", "colors", "size"):
        value = variant.get(name)
        result[name] = value if isinstance(value, str) else None
    for source, name in (("inventory", "inventory"), ("effectiveStock", "effective_stock")):
        value = variant.get(source)
        result[name] = value if type(value) is int and 0 <= value < 2**53 else None
    for source, name in (
        ("shippingWeight", "shipping_weight_kg"),
        ("shippingLength", "shipping_length_cm"),
        ("shippingWidth", "shipping_width_cm"),
        ("shippingHeight", "shipping_height_cm"),
    ):
        value = variant.get(source)
        result[name] = value if type(value) in (int, float) and 0 < value < 2**53 else None
    enabled = variant.get("enabled")
    result["enabled"] = enabled if type(enabled) is bool else None
    return result


def _product_diagnostics(item, store_id):
    if item["storeId"] != store_id:
        raise JoomReadError("Joom returned diagnostics for another store.")
    product_id = item["id"]
    findings = item["diagnoses"]
    if not isinstance(product_id, str) or not product_id or not isinstance(findings, list):
        raise JoomReadError("Joom returned invalid product diagnostics.")
    return product_id, [
        {
            "kind": finding["kind"],
            "title": str(finding["title"])[:180],
            "note": str(finding.get("note") or "")[:500],
            "regions": finding.get("regions"),
            "variant_skus": finding.get("variantSkus"),
        }
        for finding in findings
    ]


def _parse_time(value):
    date = datetime.fromisoformat(value)
    if date.tzinfo is None:
        raise JoomReadError("Joom order timestamps must include a time zone.")
    return date


def _shipment_summary(shipment):
    if not isinstance(shipment, dict):
        return None
    number = shipment.get("trackingNumber")
    provider = shipment.get("provider")
    number = number.strip() if isinstance(number, str) else ""
    provider = provider.strip() if isinstance(provider, str) else ""
    if not number or len(number) > 120:
        return None
    shipped_at = shipment.get("shippedTimestamp")
    if shipped_at:
        try:
            _parse_time(shipped_at)
        except (JoomReadError, ValueError, TypeError):
            shipped_at = None
    return {"tracking_number": number, "provider": provider[:120], "shipped_at": shipped_at or None}


def _money_amount(value):
    if isinstance(value, str) and len(value) <= 40 and re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", value):
        return value
    return None


def _order_pricing(prices):
    fields = {
        "buyer_paid": "buyerGmv",
        "order_price": "orderPrice",
        "commission": "commissionAmount",
        "buyer_joom_shipping": "joomShippingPrice",
        "joom_shipping_cost": "actualJoomShippingPrice",
        "refund": "refundAmount",
    }
    result = {}
    for name, source in fields.items():
        value = _money_amount(prices.get(source))
        if value is not None:
            result[name] = value
    condition = prices.get("specialLogisticsPriceConditions")
    if condition in (
        "merchantWillBeChargedForUsingJoomLogistics", "merchantWillBePayedJoomShippingPrice",
        "notApplicable", "willBeDeterminedAfterFulfill",
    ):
        result["joom_shipping_condition"] = condition
    return result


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
    warehouse_fulfillment = item.get("isFbj") is True
    shipping_type = item.get("allowedShippingTypes")
    if shipping_type not in ("offlineOnly", "offlineOrOnline", "onlineOnly"):
        shipping_type = None
    status = item["status"]
    fulfillment_allowed = (status in FULFILLABLE_ORDER_STATUSES and
                           item.get("isFulfillmentAllowed") is True and not warehouse_fulfillment)
    refund = item.get("refund")
    refund_price = refund.get("price") if isinstance(refund, dict) else None
    if not isinstance(refund_price, str) or len(refund_price) > 40 or not re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", refund_price):
        refund_price = None
    hours_left = item.get("hoursToFulfill")
    ship_window = None
    if type(hours_left) is int and hours_left >= 0 and fulfillment_allowed:
        ship_window = {"hours_left": hours_left, "observed_at": datetime.now(timezone.utc).isoformat()}
    return {
        "platform": "joom",
        "store_id": store_id,
        "order_id": order_id,
        "product_id": product["id"],
        "product_sku": product["sku"],
        "variant_id": product["variant"]["id"],
        "variant_sku": product["variant"]["sku"],
        "quantity": quantity,
        "status": status,
        "fulfillment_allowed": fulfillment_allowed,
        "shipping_options": {
            "type": shipping_type,
            "warehouse_fulfillment": warehouse_fulfillment,
        },
        "ordered_at": item["orderTimestamp"],
        "updated_at": item["updateTimestamp"],
        "currency": item["currency"],
        "unit_price": prices["unitPrice"],
        "shipping_price": prices["shippingPrice"],
        "pricing": _order_pricing(prices),
        "refund_price": refund_price,
        "shipment": _shipment_summary(item.get("shipment")),
        "ship_window": ship_window,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True)
    parser.add_argument("--updated-from", help="RFC3339 timestamp for changed orders")
    show = parser.add_mutually_exclusive_group()
    show.add_argument("--orders", action="store_true", help="Include order summaries")
    show.add_argument("--products", action="store_true", help="Read product and availability summaries")
    args = parser.parse_args()
    read = read_products if args.products else read_orders
    try:
        items = read(args.store, os.environ.get("JOOM_ACCESS_TOKEN"), updated_from=args.updated_from)
    except (JoomReadError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
    result = {"count": len(items)}
    if args.products:
        result["products"] = items
    elif args.orders:
        result["orders"] = items
    json.dump(result, sys.stdout, ensure_ascii=True)
    print()


if __name__ == "__main__":
    main()
