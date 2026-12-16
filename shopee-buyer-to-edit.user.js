// ==UserScript==
// @name         【Shopee】✏️ 商品ページから編集へ
// @namespace    gcs-shopee-buyer-to-edit
// @version      1.1.6
// @updateURL    https://gucci1119.github.io/shopee-compare/shopee-buyer-to-edit.meta.js
// @downloadURL  https://gucci1119.github.io/shopee-compare/shopee-buyer-to-edit.user.js
// @description  自店のShopee販売ページと編集ページを往復し、販売ページの写真をメルカリ・Googleで画像検索する。
// @author       グッチー
// @match        https://shopee.ph/*
// @match        https://shopee.sg/*
// @match        https://shopee.com.my/*
// @match        https://shopee.com.br/*
// @match        https://shopee.vn/*
// @match        https://shopee.co.th/*
// @match        https://shopee.tw/*
// @match        https://seller.shopee.ph/portal/product*
// @match        https://seller.shopee.sg/portal/product*
// @match        https://seller.shopee.com.my/portal/product*
// @match        https://seller.shopee.com.br/portal/product*
// @match        https://banhang.shopee.vn/portal/product*
// @match        https://seller.shopee.co.th/portal/product*
// @match        https://seller.shopee.tw/portal/product*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @run-at       document-idle
// ==/UserScript==

/* 2026-11-13 本人「このページから商品編集ページに飛べるようになるのも作れる？」「各国のね」（00 事業本部経由・05 が作った）。
   - 2026-12-12：Seller Center の Product Details にも同じ商品の販売ページへ戻るボタンを出す。
   - 自店の店番号を確認できる商品だけに出す。ほかの店の商品には出さない。
   - 画像検索は押した時に、選択中の明細または現在の商品画像の公開URLを検索先へ渡す。自店の商品と店舗の組だけを端末内に保持する。
   - 1.0.1（11/13 00 事業本部）：第3店舗（TW・SG・MY・PH・TH。BR・VN には無い）の店番号を足した＝shop3/publish_product.py の S3・ledger.jsonl の shop_id と同じ。 */
(function () {
    'use strict';
    const VER = '1.1.6';
    /* 国ごとの Seller Center（ポータルの REGIONS と同じ。VN は banhang） */
    const SC_HOST = {
        'shopee.ph': 'seller.shopee.ph', 'shopee.sg': 'seller.shopee.sg', 'shopee.com.my': 'seller.shopee.com.my',
        'shopee.com.br': 'seller.shopee.com.br', 'shopee.vn': 'banhang.shopee.vn', 'shopee.co.th': 'seller.shopee.co.th', 'shopee.tw': 'seller.shopee.tw'
    };
    /* 自店の店番号（本店＋2店舗目＝ポータルの控えで確かめた13店・第3店舗5店＝shop3/publish_product.py の S3） */
    const OWN_SHOPS = {
        'shopee.ph': ['695473017', '1863977220', '1938012303'],
        'shopee.sg': ['679971186', '1863979752', '1938012197'],
        'shopee.com.my': ['694820126', '1863981586', '1938012258'],
        'shopee.com.br': ['1501965253', '1739757840'],
        'shopee.vn': ['1501966099'],
        'shopee.co.th': ['695468830', '1863982949', '1938012329'],
        'shopee.tw': ['329040471', '1863984079', '1938012095']
    };
    const host = location.hostname.replace(/^www\./, '');
    const sellerSite = Object.keys(SC_HOST).find(site => SC_HOST[site] === host);
    const buyerSite = sellerSite || host;
    if (!Object.hasOwn(SC_HOST, buyerSite)) return;
    const BTN_ID = 'gcs-b2e-btn';
    const SEARCH_ID = 'gcs-b2e-image-search';
    const TIP = sellerSite ? '同じ商品のShopee販売ページを開きます' : '同じ商品をSeller Centerの編集ページで開きます';
    const PRODUCT_LINKS = 'a[href*="/product/"], a[href*="-i."]';
    const CACHE_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
    const CACHE_REFRESH_AGE = 24 * 60 * 60 * 1000;
    const CACHE_LIMIT = 256;

    function shopCacheKey(shop) {
        return `seen-products:${buyerSite}:${shop}`;
    }
    function shopCache(shop) {
        if (typeof GM_getValue !== 'function') return {};
        return GM_getValue(shopCacheKey(shop), {}) || {};
    }
    function rememberProduct({ item, shop }) {
        if (typeof GM_setValue !== 'function') return;
        const now = Date.now();
        const seen = shopCache(shop);
        if (seen[item] > now - CACHE_REFRESH_AGE) return;
        const recent = Object.entries(seen)
            .filter(([previousItem, time]) => previousItem !== item && time > now - CACHE_MAX_AGE)
            .sort((first, second) => second[1] - first[1])
            .slice(0, CACHE_LIMIT - 1);
        GM_setValue(shopCacheKey(shop), Object.fromEntries([[item, now], ...recent]));
    }

    function buyerIds(p) {
        let m = p.match(/-i\.(\d{4,12})\.(\d{5,15})(?:$|[/?#])/);
        if (!m) m = p.match(/^\/product\/(\d{4,12})\/(\d{5,15})(?:$|[/?#])/);
        return m ? { shop: m[1], item: m[2] } : null;
    }
    function sellerIds(url) {
        const product = url.pathname.match(/^\/portal\/product\/(\d{5,15})\/?$/);
        if (!product) return null;
        const shops = [...url.searchParams.getAll('cnsc_shop_id'), ...url.searchParams.getAll('shop_id')];
        const shop = shops[0] || '';
        const invalidShop = shops.length > 0 && (!/^\d{4,12}$/.test(shop) || shops.some(id => id !== shop));
        return { item: product[1], shop, invalidShop };
    }
    function linkedIds(href) {
        if (!href) return null;
        let url;
        try { url = new URL(href, location.href); } catch (_) { return null; }
        if (url.protocol !== 'https:') return null;
        if (url.origin === location.origin) {
            const ids = sellerIds(url);
            return ids && !ids.invalidShop ? ids : null;
        }
        return url.hostname.replace(/^www\./, '') === buyerSite ? buyerIds(url.pathname) : null;
    }
    function readIds() {
        if (!sellerSite) return buyerIds(location.pathname);
        const ids = sellerIds(new URL(location.href));
        if (!ids || ids.invalidShop) return null;
        if (ids.shop) return ids;

        // Seller Center can omit the shop in links from Product List and Webchat.
        // Use only links or prior navigation that identify the same product and shop.
        const shops = new Set();
        const add = href => {
            const match = linkedIds(href);
            if (match?.item === ids.item && match.shop) shops.add(match.shop);
        };
        for (const link of document.querySelectorAll(PRODUCT_LINKS)) {
            if (link.id !== BTN_ID) add(link.href);
        }
        add(document.referrer);
        const nav = window.navigation;
        for (const entry of nav?.entries?.() || []) {
            if (entry.index < nav.currentEntry?.index) add(entry.url);
        }
        if (shops.size) return shops.size === 1 ? { item: ids.item, shop: shops.values().next().value } : null;

        // A new tab may have no referrer or previous entries. Reuse an exact
        // item and shop pair only after it has appeared on a loaded product page.
        const cutoff = Date.now() - CACHE_MAX_AGE;
        const remembered = OWN_SHOPS[buyerSite].filter(shop => shopCache(shop)[ids.item] > cutoff);
        return remembered.length === 1 ? { item: ids.item, shop: remembered[0], remembered: true } : null;
    }
    function switchUrl(ids) {
        if (sellerSite) return `https://${buyerSite}/product/${ids.shop}/${ids.item}`;
        return `https://${SC_HOST[buyerSite]}/portal/product/${ids.item}?cnsc_shop_id=${ids.shop}`;
    }
    function findAnchor(ids) {
        if (sellerSite) {
            const detailPath = `/portal/product/${ids.item}`;
            const detail = [...document.querySelectorAll('.eds-breadcrumb a.breadcrumb-name')]
                .find(link => link.pathname.replace(/\/$/, '') === detailPath);
            if (detail) return detail.closest('.eds-breadcrumb');
        }
        const heading = document.querySelector('h1');
        return heading?.textContent.trim() ? heading : null;
    }
    function makeBtn(ids) {
        const b = document.createElement('a');
        b.id = BTN_ID; b.textContent = sellerSite ? '販売ページ ↗' : '編集ページ ↗'; b.title = TIP;
        b.href = switchUrl(ids); b.target = '_blank'; b.rel = 'noopener noreferrer';
        b.dataset.item = ids.item; b.dataset.shop = ids.shop; b.dataset.ver = VER;
        b.style.cssText = 'display:inline-block;margin:6px 0 6px 0;padding:6px 12px;border-radius:6px;background:#ee4d2d;color:#fff;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;line-height:1.3;z-index:2147483000;';
        return b;
    }

    function publicProductPhoto(raw) {
        let photo;
        try { photo = new URL(raw, location.href); } catch (_) { return ''; }
        const cdn = /(?:^|\.)(?:susercontent\.com|shopeemobile\.com)$|^(?:img\.sp\.mms|cf)\.shopee\.(?:com(?:\.(?:br|my|sg|tw|vn|th))?|co\.th|sg|tw|ph|vn)$/i;
        const file = photo.pathname.match(/^\/file\/([a-z0-9._-]+)(?:@[a-z0-9._,-]+)?$/i);
        if (photo.protocol !== 'https:' || photo.port || photo.username || photo.password || !cdn.test(photo.hostname) || !file) return '';
        photo.search = '';
        photo.hash = '';
        photo.pathname = '/file/' + file[1].replace(/_tn$/i, '');
        return photo.href;
    }

    function elementPhoto(element) {
        if (!element) return '';
        const img = element.matches('img') ? element : element.querySelector('img');
        const direct = publicProductPhoto(img?.currentSrc || img?.src);
        if (direct) return direct;
        for (const node of [element, ...element.querySelectorAll('[style*="background-image"]')]) {
            const image = getComputedStyle(node).backgroundImage.match(/^url\(["']?([^"')]+)["']?\)$/);
            const photo = image && publicProductPhoto(image[1]);
            if (photo) return photo;
        }
        return '';
    }

    function activeProductPhoto(heading) {
        const selectedSelector = 'button[aria-pressed="true"], button[aria-checked="true"], button[aria-selected="true"], button[class*="variation"][class*="selected"]';
        const origin = heading.getBoundingClientRect();
        for (let scope = heading.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
            for (const option of scope.querySelectorAll(selectedSelector)) {
                if (!option.getClientRects().length) continue;
                const photo = elementPhoto(option);
                if (photo) return photo;
            }
            const hero = [...scope.querySelectorAll('img, [style*="background-image"]')]
                .map(node => ({node, rect:node.getBoundingClientRect()}))
                .filter(({rect}) => rect.width >= 160 && rect.height >= 160 && rect.top >= origin.top - 620 && rect.top <= origin.top + 520)
                .sort((a,b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
            for (const {node} of hero) {
                const photo = elementPhoto(node);
                if (photo) return photo;
            }
        }
        return '';
    }

    function placeImageSearch(edit, heading, ids) {
        if (sellerSite) return;
        if (edit.nextElementSibling?.id === SEARCH_ID) return;
        const bar = document.createElement('span');
        bar.id = SEARCH_ID;
        bar.style.cssText = 'display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center;margin:4px 0 4px 8px;vertical-align:middle;';
        const notice = document.createElement('span');
        notice.setAttribute('role', 'status');
        notice.style.cssText = 'font:12px sans-serif;color:#9a3412;';
        for (const [name, mercari] of [['メルカリ画像検索', true], ['Google画像検索', false]]) {
            const link = document.createElement('a');
            link.textContent = name;
            link.href = '#';
            link.target = '_blank';
            link.rel = mercari ? 'noopener' : 'noopener noreferrer';
            link.referrerPolicy = mercari ? 'origin' : 'no-referrer';
            link.style.cssText = 'padding:6px 9px;border:1px solid #d6d9df;border-radius:6px;background:#fff;color:#293241;font:600 13px/1.3 sans-serif;text-decoration:none;white-space:nowrap;';
            const update = event => {
                const now = readIds();
                const photo = now?.item === ids.item && now.shop === ids.shop && heading.isConnected && activeProductPhoto(heading);
                if (!photo) {
                    event.preventDefault();
                    link.href = '#';
                    notice.textContent = '商品画像の表示を待ってから押してください。';
                    return;
                }
                notice.textContent = '';
                link.href = mercari
                    ? 'https://jp.mercari.com/#' + new URLSearchParams({ 'gcs-shopee-photo': photo })
                    : 'https://lens.google.com/uploadbyurl?' + new URLSearchParams({ url: photo, hl: 'ja' });
            };
            link.addEventListener('click', update);
            link.addEventListener('auxclick', update);
            bar.appendChild(link);
        }
        bar.appendChild(notice);
        edit.after(bar);
    }

    function place() {
        const ids = readIds();
        const old = document.getElementById(BTN_ID);
        const own = ids && OWN_SHOPS[buyerSite].includes(ids.shop);
        if (!own) { old?.remove(); document.getElementById(SEARCH_ID)?.remove(); return; }

        const anchor = findAnchor(ids);
        if (anchor && !ids.remembered && (!sellerSite || anchor.matches('.eds-breadcrumb'))) rememberProduct(ids);
        const sameProduct = old && old.dataset.item === ids.item && old.dataset.shop === ids.shop;
        if (!sameProduct || !anchor) document.getElementById(SEARCH_ID)?.remove();
        if (!sameProduct) old?.remove();
        const button = sameProduct ? old : makeBtn(ids);
        if (anchor) {
            if (anchor.nextElementSibling === button && button.style.position !== 'fixed') {
                placeImageSearch(button, anchor, ids);
                return;
            }
            button.style.position = '';
            button.style.top = '';
            button.style.right = '';
            button.style.boxShadow = '';
            button.style.marginLeft = sellerSite ? '12px' : '';
            anchor.insertAdjacentElement('afterend', button);
            placeImageSearch(button, anchor, ids);
            return;
        }
        if (button.style.position === 'fixed' && button.isConnected) return;
        button.style.position = 'fixed';
        button.style.top = '90px';
        button.style.right = '16px';
        button.style.boxShadow = '0 2px 8px rgba(0,0,0,.25)';
        button.style.marginLeft = '';
        document.body.appendChild(button);
    }
    const anchorSelector = sellerSite ? '.eds-breadcrumb, h1' : 'h1';
    const changedSelector = `${anchorSelector}, #${BTN_ID}, #${SEARCH_ID}`;
    let queued = false;
    function schedulePlacement() {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
            queued = false;
            try { place(); } catch (error) {
                console.warn('[Shopee 商品ページリンク]', error);
            }
        });
    }

    // 同一タブの商品移動と、あとから追加・差し替えられるヘッダーに追従する。
    if (window.navigation && 'oncurrententrychange' in window.navigation) {
        window.navigation.addEventListener('currententrychange', schedulePlacement);
    } else {
        setInterval(schedulePlacement, 1500);
    }
    if (sellerSite && typeof GM_addValueChangeListener === 'function') {
        for (const shop of OWN_SHOPS[buyerSite]) {
            GM_addValueChangeListener(shopCacheKey(shop), (_key, _oldValue, _newValue, remote) => {
                if (remote) schedulePlacement();
            });
        }
    }
    const observer = new MutationObserver(records => {
        const route = sellerSite ? sellerIds(new URL(location.href)) : buyerIds(location.pathname);
        if (!route || route.invalidShop) return;
        if (route.shop && !OWN_SHOPS[buyerSite].includes(route.shop)) return;
        const needsShop = sellerSite && !route.shop;
        const relevant = needsShop ? `${changedSelector}, ${PRODUCT_LINKS}` : changedSelector;
        for (const record of records) {
            const element = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
            if (element?.closest(anchorSelector) || (needsShop && record.type === 'attributes' && element?.matches('a'))) {
                schedulePlacement();
                return;
            }
            for (const node of [...record.addedNodes, ...record.removedNodes]) {
                if (node.nodeType === Node.ELEMENT_NODE && (node.matches(relevant) || node.querySelector(relevant))) {
                    schedulePlacement();
                    return;
                }
            }
        }
    });
    observer.observe(document.documentElement, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['href'],
    });
    schedulePlacement();
})();
