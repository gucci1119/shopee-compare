// ==UserScript==
// @name         【ポータル】Shopee注文をSNで直接開く
// @name:ja      【Shopee注文】🔗 注文番号から注文画面を開く
// @namespace    https://gucci1119.github.io/shopee-compare/
// @version      1.1.0
// @updateURL    https://gucci1119.github.io/shopee-compare/shopee-order-open.meta.js
// @downloadURL  https://gucci1119.github.io/shopee-compare/shopee-order-open.user.js
// @description  ポータルの注文番号のリンク（…/portal/sale/order#smdsn=<注文番号>）から、その注文の詳細ページへ進む。リンクの店と Chrome の店が違う時は、どの Chrome で開くかを画面の上に出す。読むだけで、注文は操作しない。
// @author       Shopee OS
// @include      /^https:\/\/(seller\.shopee\.[a-z.]+|banhang\.shopee\.vn)\/portal\/sale\/(order|return)/
// @grant        none
// @run-at       document-start
// ==/UserScript==
/* 1.1.0（2026-12-27 05・00 の頼み）：前は検索欄へ番号を打ち込むだけで、店が違う時は30秒で黙って止まった。VN（banhang）では動いていなかった。
   伝票 6.0.6 と同じ呼び方で注文の内部番号を読み（読むだけ）、だめな時だけ前の「検索欄に入れる」形にする。
   リンクの店番号は ?cnsc_shop_id=。返品のリンクは #smdret=（店の確かめだけ）。 */
(function () {
  'use strict';
  const h = location.hash || '';
  const mo = h.match(/smdsn=([A-Za-z0-9]+)/), mr = h.match(/smdret=([A-Za-z0-9]+)/);
  if (!mo && !mr) return;
  const sn = (mo || mr)[1], host = location.hostname;
  const ids = new URLSearchParams(location.search).getAll('cnsc_shop_id');
  const want = ids.length === 1 && /^\d{1,15}$/.test(ids[0]) ? ids[0] : '';
  const REGION = { 'seller.shopee.ph': 'ph', 'seller.shopee.co.th': 'th', 'banhang.shopee.vn': 'vn', 'seller.shopee.sg': 'sg', 'seller.shopee.com.my': 'my', 'seller.shopee.com.br': 'br', 'seller.shopee.tw': 'tw' };
  const LINE = { 1: [1501965253, 1501966099, 695473017, 679971186, 694820126, 695468830, 329040471], 2: [1863977220, 1863979752, 1863981586, 1863982949, 1863984079, 1739757840], 3: [1938012095, 1938012197, 1938012258, 1938012303, 1938012329] };
  const lineOf = id => Object.keys(LINE).find(k => LINE[k].includes(Number(id))) || '';
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  let bar = null;
  async function say(text) {
    for (let i = 0; i < 100 && !document.body; i++) await sleep(100);
    if (!document.body) return;
    if (!bar) {
      bar = document.createElement('div'); bar.id = 'smd-order-open-bar';
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483000;padding:10px 44px 10px 14px;background:#fff4e5;color:#7a3e00;border-bottom:2px solid #e8710a;font:600 14px/1.5 sans-serif;';
      const t = document.createElement('span'), x = document.createElement('button');
      x.textContent = '×'; x.type = 'button'; x.setAttribute('aria-label', '閉じる'); x.style.cssText = 'position:absolute;right:10px;top:6px;border:0;background:none;font-size:20px;cursor:pointer;color:inherit;';
      x.addEventListener('click', () => { bar.remove(); bar = null; });
      bar.appendChild(t); bar.appendChild(x); document.body.appendChild(bar);
    }
    bar.firstChild.textContent = text;
  }

  async function call(path, mode, body) {
    const q = new URLSearchParams();
    if (want && mode !== 'plain') {
      if (mode === 'full') {
        const c = document.cookie.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
        if (c) { q.set('SPC_CDS', c[1]); q.set('SPC_CDS_VER', '2'); }
        q.set('cbsc_shop_region', REGION[host] || '');
      }
      q.set('cnsc_shop_id', want);
    }
    const qs = q.toString(), opt = { method: body ? 'POST' : 'GET', credentials: 'include', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) };
    if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const d = await (await fetch('https://' + host + path + (qs ? '?' + qs : ''), opt)).json();
    if (!d || d.code !== 0 || !d.data) throw new Error('code=' + (d && d.code));   // code の無い返事を「0件」と取り違えない
    return d;
  }
  const shopNow = async mode => { try { return String((await call('/api/selleraccount/shop_info/', mode)).data?.shop_id || ''); } catch (_) { return ''; } };
  function snState(o) {   // 'same'＝その注文・'other'＝別の注文・''＝番号が返ってこない
    const seen = [];
    (function walk(x, n) { if (!x || typeof x !== 'object' || n > 3) return; for (const k of Object.keys(x)) { if (/^order_?sn$/i.test(k) && typeof x[k] === 'string') seen.push(x[k]); else walk(x[k], n + 1); } })(o, 0);
    return !seen.length ? '' : seen.includes(sn) ? 'same' : 'other';
  }

  /* 前からの形：検索欄に番号を入れて、その番号が書いてある行の詳細へ進む（絞り込む前の別の注文へ進まない） */
  function rowHasSn(a) { for (let e = a, i = 0; e && i < 8; i++, e = e.parentElement) { const t = e.textContent || ''; if (t.includes(sn)) return new Set([...e.querySelectorAll('a[href]')].map(x => (x.getAttribute('href') || '').match(/\/portal\/sale\/order\/\d{6,}/)?.[0]).filter(Boolean)).size <= 1; } return false; }
  async function byBox() {
    let searched = false;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (!searched) {
        const inp = document.querySelector('input[placeholder*="order ID" i],input[placeholder*="Input order" i]');
        if (!inp) continue;
        try { Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(inp, sn); } catch (_) { inp.value = sn; }
        inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true }));
        const apply = [...document.querySelectorAll('button')].find(b => /^\s*(apply|search|検索|適用)\s*$/i.test((b.textContent || '').trim()));
        if (apply) apply.click(); else inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        searched = true; continue;
      }
      const uniq = [...new Set([...document.querySelectorAll('a[href]')].filter(a => /\/portal\/sale\/order\/\d{6,}/.test(a.getAttribute('href') || '') && rowHasSn(a)).map(a => a.getAttribute('href')))];
      if (uniq.length === 1) { location.replace(new URL(uniq[0], location.origin).href); return; }
    }
    say('注文 ' + sn + ' を自動で開けませんでした。注文番号で検索してください。');
  }

  (async () => {
    const what = mo ? '注文' : '返品', cur = await shopNow('plain');
    let modes = ['plain'];
    if (want) {
      if (cur !== want) {
        const alt = await shopNow('shop');
        if (alt !== want) {
          if (!cur && !alt) { if (mo) byBox(); return; }   // 店を読めない＝違うとは言わない
          const n = lineOf(want);
          say(n && n === lineOf(cur) ? 'この' + what + 'の店が、いま開いている店と違います。画面の上で店を切り替えてください。' : n ? 'これは第' + n + 'の' + what + 'です。第' + n + 'の Chrome で開いてください。' : 'この' + what + 'の店は、この Chrome では開けません。');
          return;
        }
        modes = ['full', 'shop'];
      } else modes = ['plain', 'full', 'shop'];
    }
    if (!mo) return;
    let d = null;
    for (const mode of modes) {
      try {
        d = await call('/api/v3/order/search_order_list_index', mode, {
          order_list_tab: 100, entity_type: 1, pagination: { from_page_number: 1, page_number: 1, page_size: 1 },
          filter: { fulfillment_type: 0, is_drop_off: 0, fulfillment_source: 0, action_filter: 0 },
          search_param: { keyword: sn, category: 1 }, sort: { sort_type: 3, ascending: false }
        });
        break;
      } catch (_) { d = null; }
    }
    if (!d) { byBox(); return; }
    const o = d.data.index_list?.[0], ss = o ? snState(o) : 'other';
    if (o && !ss && Number(d.data.pagination?.total) !== 1) { byBox(); return; }   // 番号を照らせず、1件とも言えない時は検索欄で確かめる
    if (!o || !/^\d+$/.test(String(o.order_id || '')) || ss === 'other' || (want && String(o.shop_id || '') !== want)) {
      const n = lineOf(cur);
      say('注文 ' + sn + ' は、' + (want ? 'リンクの店' : 'いま開いている店' + (n ? '（第' + n + '）' : '')) + 'に見つかりません。' + (want ? '' : 'ほかの店の注文なら、その店の Chrome で開いてください。'));
      return;
    }
    location.replace('https://' + host + '/portal/sale/order/' + o.order_id + (want ? '?cnsc_shop_id=' + want : ''));
  })();
})();
