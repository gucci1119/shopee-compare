// ==UserScript==
// @name         Shopee Add-Variation (Mercari)
// @name:ja      【Shopee出品】➕ 明細（バリエーション）を足す
// @namespace    https://github.com/kawaguchiryoya
// @version      0.3.3
// @updateURL    https://gucci1119.github.io/shopee-compare/shopee-addvar.meta.js
// @downloadURL  https://gucci1119.github.io/shopee-compare/shopee-addvar.user.js
// @description  ポータルから渡されたジョブ(URLハッシュ #smdjob=)を受け取り、Shopee商品編集ページでメルカリ画像をアップロード→バリエ追加をUI自動操作する。まずは診断＋半自動（最後の保存は人が押す）。
// @match        https://seller.shopee.ph/portal/product/*
// @match        https://seller.shopee.sg/portal/product/*
// @match        https://seller.shopee.com.my/portal/product/*
// @match        https://seller.shopee.com.br/portal/product/*
// @match        https://seller.shopee.vn/portal/product/*
// @match        https://banhang.shopee.vn/portal/product/*
// @match        https://seller.shopee.co.th/portal/product/*
// @match        https://seller.shopee.tw/portal/product/*
// @connect      static.mercdn.net
// @connect      jp.mercari.com
// @grant        GM_xmlhttpRequest
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  const VER = '0.3.3';

  /* ★店の守り（2026-12-27 05・00 の頼み）：作る通信に店番号が無く、ログイン中に選ばれている店へ作られるおそれがあった。
     URL の cnsc_shop_id・ジョブの店番号と、Shopee の「今の店」（shop_info・読むだけ）が同じ時だけ進む。違う・読めない時は保存せずに止める */
  const SHOP_REGION = { 'seller.shopee.ph': 'ph', 'seller.shopee.co.th': 'th', 'banhang.shopee.vn': 'vn', 'seller.shopee.vn': 'vn', 'seller.shopee.sg': 'sg', 'seller.shopee.com.my': 'my', 'seller.shopee.com.br': 'br', 'seller.shopee.tw': 'tw' };
  const SHOP_LINE = { 1: [1501965253, 1501966099, 695473017, 679971186, 694820126, 695468830, 329040471], 2: [1863977220, 1863979752, 1863981586, 1863982949, 1863984079, 1739757840], 3: [1938012095, 1938012197, 1938012258, 1938012303, 1938012329] };
  const shopLineOf = id => Object.keys(SHOP_LINE).find(k => SHOP_LINE[k].includes(Number(id))) || '';
  const shopLabel = s => (shopLineOf(s.id) ? '第' + shopLineOf(s.id) + ' ' : '') + (s.name || '店番号 ' + s.id);
  const urlShop = () => { const a = new URLSearchParams(location.search).getAll('cnsc_shop_id'); return !a.length ? '' : a.length === 1 && /^\d{1,15}$/.test(a[0]) ? a[0] : 'bad'; };
  const BOOT_SHOP = urlShop();   // 途中で URL から番号が消えても、開いた時の店で照らす
  function shopQuery(want) {
    const q = new URLSearchParams(), c = document.cookie.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
    if (c) q.set('SPC_CDS', c[1]); q.set('SPC_CDS_VER', '2');
    if (want) { q.set('cnsc_shop_id', want); q.set('cbsc_shop_region', SHOP_REGION[location.hostname] || ''); }
    return q.toString();
  }
  async function shopGuard(job) {
    const now = urlShop(), js = job && (job.shop_id || job.shopId) ? String(job.shop_id || job.shopId) : '';
    const all = [...new Set([BOOT_SHOP, now, js].filter(Boolean))];
    if (all.length > 1 || all.some(x => !/^\d{1,15}$/.test(x))) throw new Error('商品の店番号が食い違っているので、保存せずに止めました。ポータルのボタンから開き直してください。');
    const want = all[0] || '';
    let cur = null;
    try {
      const d = await (await fetch('/api/selleraccount/shop_info/?' + shopQuery(''), { credentials: 'include', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) })).json();
      if (d && d.code === 0 && d.data && /^\d{1,15}$/.test(String(d.data.shop_id || ''))) cur = { id: String(d.data.shop_id), name: String(d.data.name || '').slice(0, 40) };
    } catch (_) {}
    if (!cur) throw new Error('今の店を読めないので、保存せずに止めました。ページを読み直してから、もう一度押してください。');
    if (want && cur.id !== want) {
      const n = shopLineOf(want);
      throw new Error((n && n === shopLineOf(cur.id) ? 'いま開いている店が、商品の店と違います。画面の上で店を切り替えてください。' : n ? 'この商品は第' + n + 'の店の物です。第' + n + 'の Chrome で開いてください。' : '商品の店が、この Chrome の店と違います。') + '（いまの店：' + shopLabel(cur) + '。何も保存していません）');
    }
    return { want, cur };
  }

  // --- ジョブ受け取り（URLハッシュ #smdjob=base64(JSON)） ---
  function readJob() {
    const m = (location.hash || '').match(/[#&]smdjob=([^&]+)/);
    if (!m) return null;
    try { return JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1]))))); } catch (e) { return null; }
  }

  // --- ユーティリティ ---
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  function setReactValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setFile(input, file) {
    const dt = new DataTransfer(); dt.items.add(file);
    Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function fetchImageFile(url, name) {
    return new Promise((res, rej) => {
      GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'blob', timeout: 30000,
        onload: r => { try { const type = r.response.type || 'image/jpeg'; res(new File([r.response], name || 'mercari.jpg', { type })); } catch (e) { rej(e); } },
        onerror: () => rej(new Error('画像取得失敗')), ontimeout: () => rej(new Error('画像取得タイムアウト')),
      });
    });
  }

  // --- 画像アップロードのimg_idを捕捉（MMS確定リクエストのimg_idを拾う） ---
  let lastImgId = null;
  (function hookXhr() {
    const of = window.fetch;
    window.fetch = function (input, init) {
      const p = of.apply(this, arguments);
      try {
        if (init && init.method && init.method.toUpperCase() === 'POST' && typeof init.body === 'string' && /"img_id"/.test(init.body)) {
          const m = init.body.match(/"img_id"\s*:\s*"([^"]+)"/); if (m) lastImgId = m[1];
        }
      } catch (_) {}
      return p;
    };
    const os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      try { if (typeof body === 'string' && /"img_id"/.test(body)) { const m = body.match(/"img_id"\s*:\s*"([^"]+)"/); if (m) lastImgId = m[1]; } } catch (_) {}
      return os.apply(this, arguments);
    };
  })();

  // --- パネルUI ---
  let logEl;
  function log(msg, color) { if (logEl) { const d = document.createElement('div'); d.textContent = msg; if (color) d.style.color = color; logEl.appendChild(d); logEl.scrollTop = logEl.scrollHeight; } console.log('[addvar]', msg); }
  function panel(job) {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:999999;width:320px;background:#fff;border:2px solid #ee4d2d;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.25);font-size:12px;font-family:sans-serif;overflow:hidden';
    box.innerHTML = `<div style="background:#ee4d2d;color:#fff;padding:8px 10px;font-weight:700;display:flex;align-items:center;gap:6px">🛒 メルカリ→バリエ追加 <span style="font-weight:400;font-size:10px;opacity:.8">v${VER}</span><span style="margin-left:auto;cursor:pointer" class="av-x">✕</span></div>
      <div style="padding:10px">
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">${job.image ? `<img src="${job.image}" style="width:44px;height:44px;object-fit:cover;border-radius:6px">` : ''}<div style="flex:1;min-width:0"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${job.name || ''}</div><div style="color:#888">価格 ${job.price || '-'} / 在庫 ${job.stock != null ? job.stock : '-'}</div></div></div>
        <div style="display:flex;gap:6px;margin-bottom:8px">
          <button class="av-diag" style="flex:1;padding:6px;border:1px solid #ddd;background:#fff;border-radius:6px;cursor:pointer">🔍 診断</button>
          <button class="av-run" style="flex:1;padding:6px;border:1px solid #ee4d2d;background:#ee4d2d;color:#fff;border-radius:6px;cursor:pointer;font-weight:600">▶ バリエ追加を実行</button>
        </div>
        <div class="av-log" style="max-height:160px;overflow:auto;background:#fafafa;border:1px solid #eee;border-radius:6px;padding:6px;font-size:11px;line-height:1.5;font-family:monospace"></div>
      </div>`;
    document.body.appendChild(box);
    logEl = box.querySelector('.av-log');
    box.querySelector('.av-x').addEventListener('click', () => box.remove());
    box.querySelector('.av-diag').addEventListener('click', () => diagnose());
    box.querySelector('.av-run').addEventListener('click', () => run(job));
  }

  // --- 診断：バリエ/画像アップロードのDOMをマップ ---
  function diagnose() {
    logEl.innerHTML = '';
    log('=== 診断 ===');
    const fi = $$('input[type=file]');
    log('file input: ' + fi.length + '個 (' + [...new Set(fi.map(f => f.className))].join(', ') + ')');
    const varSpan = $$('*').find(e => e.children.length === 0 && /^Variations?$/i.test(norm(e.textContent)));
    log('Variations見出し: ' + (varSpan ? 'あり' : '無'));
    // 「Add」系ボタン
    const adds = $$('button,[role=button]').filter(b => /add|追加|adicionar/i.test(norm(b.textContent)) && norm(b.textContent).length < 30);
    log('Addボタン: ' + adds.map(b => '「' + norm(b.textContent) + '」').slice(0, 8).join(' '));
    // eds-upload コンポーネント
    const ups = $$('.eds-upload, [class*=upload]');
    log('uploadコンポーネント: ' + ups.length + '個');
    log('★このログを開発者に伝えてください（セレクタ確定に使います）');
  }

  // --- 実行：画像をアップロード枠でimg_id化 → update_product_infoでバリエ確定（API方式） ---
  const modelPrice = (m) => { const p = m && m.price_info; const v = p ? (p.input_normal_price != null && p.input_normal_price !== '' ? p.input_normal_price : p.normal_price) : null; return v != null && v !== '' && Number(v) > 0 ? String(v) : null; };   // 読めない時は null（0 で上書きしない）
  const modelStock = (m) => { const sd = m.stock_detail || {}; const si = (sd.seller_stock_info || [])[0]; const v = (si && si.sellable_stock != null) ? si.sellable_stock : sd.total_available_stock; return v != null && v !== '' && Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null; };
  let running = false, saved = false;   // 待つ間・保存してから読み直すまでに、もう一度押しても2つ足さない
  async function run(job) {
    if (running || saved) return;
    running = true;
    logEl.innerHTML = '';
    try {
      const pid = (location.pathname.match(/product\/(\d+)/) || [])[1];
      if (!pid) { log('product_id不明', '#d93025'); return; }
      const shop = await shopGuard(job);
      log('店：' + shopLabel(shop.cur), '#1565c0');
      const base = 'https://' + location.host + '/api/v3/product/';
      const withCds = (path, extra, num) => { const p = new URLSearchParams(shopQuery(num)); Object.entries(extra || {}).forEach(([k, v]) => p.set(k, v)); return base + path + '?' + p.toString(); };

      log('① メルカリ画像を取得中…');
      const file = await fetchImageFile(job.image, 'mercari_' + pid + '.jpg');
      log('✓ 画像 ' + Math.round(file.size / 1024) + 'KB', '#1a7f37');

      // ② 画像アップロード枠にファイルを入れて img_id を得る。バリエ用スロット優先（メインはクロップが出るため）
      const inputs = [...document.querySelectorAll('input.eds-upload__input, .eds-upload input[type=file]')];
      const varSlot = inputs.find(i => !i.closest('.shopee-image-manager'));
      const fin = varSlot || inputs[0] || document.querySelector('input[type=file]');
      if (!fin) { log('✗ アップロード枠が見つかりません（🔍診断で報告を）', '#d93025'); return; }
      lastImgId = null;
      log('② 画像をアップロード中…' + (varSlot ? '(バリエ枠)' : '(メイン枠)'));
      log('⚠️ クロップ/確認画面が出たら「確定/Confirm」を押してください（自動でも試みます）', '#8a6d3b');
      setFile(fin, file);
      // クロップ/確認モーダルが出たら自動で「確定」を押す。並行して img_id を待つ（最大90秒＝手動確定の余地）
      let w = 0;
      while (!lastImgId && w < 180) {
        await sleep(500); w++;
        try {
          const dlg = [...document.querySelectorAll('[role=dialog], .eds-modal, .eds-modal__box, [class*=modal], [class*=crop], [class*=cropper]')].find(d => d.offsetParent !== null && [...d.querySelectorAll('button')].some(b => b.offsetParent !== null));
          if (dlg) {
            const ok = [...dlg.querySelectorAll('button')].find(b => b.offsetParent !== null && /(confirm|確定|完成|concluir|conclu|ok|done|apply|salvar|save|保存|使用|use)/i.test(norm(b.textContent)) && !/(cancel|取消|cancelar|voltar|back|reset)/i.test(norm(b.textContent)));
            const primary = ok || dlg.querySelector('button.eds-button--primary, button[class*=primary]');
            if (primary && !primary.__smdClicked) { primary.__smdClicked = true; log('・確認モーダルを自動クリック: 「' + norm(primary.textContent).slice(0, 14) + '」'); primary.click(); }
          }
        } catch (_) {}
      }
      if (!lastImgId) { log('✗ img_id取得できず（クロップ確認が自動化できなかった可能性。🔍診断ログを共有ください）', '#d93025'); return; }
      const imgId = lastImgId;
      log('✓ img_id 取得', '#1a7f37');

      // ③ 現在の商品情報。店番号ありで読み、120420027 の時だけ番号なし。同じ付け方で保存する
      log('③ 商品情報を取得…');
      let num = shop.want;
      const load = async () => {
        const jr = await fetch(withCds('get_product_info', { is_draft: 'false', product_id: pid }, num), { credentials: 'include', signal: AbortSignal.timeout(30000) }).then(r => r.json());
        if (num && jr && jr.code === 120420027) { num = ''; return load(); }
        if (!jr || jr.code !== 0) throw new Error('get_product_info失敗 code=' + (jr && jr.code));
        return (jr.data && (jr.data.product_info || jr.data)) || {};
      };
      const build = (pi) => {   // 読んだ中身から、保存する中身を作る。危ない時は止める
        const tiers = JSON.parse(JSON.stringify(pi.std_tier_variation_list || [])), list = pi.model_list || [];
        if (!tiers.length || !(tiers[0].value_list || []).length) throw new Error('この商品はバリエ型ではありません（単品→バリエ化は未対応）');
        if (tiers.length !== 1 || list.some(m => (m.tier_index || []).length !== 1)) throw new Error('明細が2段（色×サイズなど）の商品か、明細の並びを読めない商品です。形が合わないので、保存せずに止めました。Seller Centre の編集画面で足してください。');
        const key = (s) => norm(String(s == null ? '' : s)).toLowerCase();
        const same = tiers[0].value_list.find(v => key(v.custom_value) === key(job.name)) || (key(job.sku) && list.find(m => key(m.sku) === key(job.sku)));
        if (same) throw new Error('同じ名前か SKU の明細がもうあります（' + (same.custom_value || same.sku) + '）。2つ目を足さないように、保存せずに止めました。');
        const bad = list.filter(m => modelPrice(m) == null || modelStock(m) == null);
        if (!list.length || bad.length) throw new Error('値段か在庫を読めない明細があります（' + (bad.length || '全部') + '件）。0 で上書きしないように、保存せずに止めました。');
        const newIdx = tiers[0].value_list.length;
        tiers[0].value_list.push({ id: 0, custom_value: job.name, selling_point: '', image_id: imgId });
        const models = list.map(m => ({ id: m.id, tier_index: m.tier_index || [], sku: m.sku || '', price: modelPrice(m), stock_setting_list: [{ sellable_stock: modelStock(m) }] }));
        models.push({ id: 0, tier_index: [newIdx], is_default: false, sku: job.sku || '', price: String(job.price || '0'), gtin_code: '', confirm_empty_gtin: false, stock_setting_list: [{ sellable_stock: parseInt(job.stock, 10) || 0 }], ssp_id: 0, cssp_id: 0 });
        return { std_tier_variation_list: tiers, model_list: models };
      };
      build(await load());

      if (!confirm('この商品に新バリエ「' + job.name + '」（価格 ' + job.price + ' / 在庫 ' + job.stock + '）を追加してShopeeに保存します。\n店：' + shopLabel(shop.cur) + (shop.want ? '' : '（開いた URL に店番号がありません。この店でよいか確かめてください）') + '\nよろしいですか？')) { log('中止しました'); return; }

      const info = build(await load());   // 確認の間に売れた分を、古い在庫で書き戻さない
      const again = await shopGuard(job);   // 保存する直前にもう一度見る。ここから送るまで何も待たない
      if (again.cur.id !== shop.cur.id) throw new Error('確認の間に店が切り替わったので、保存せずに止めました。');
      log('④ バリエを保存中…');
      let wr = null, st = 0;
      try { const x = await fetch(withCds('update_product_info', {}, num), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ product_id: Number(pid), product_info: info, is_draft: false }), signal: AbortSignal.timeout(120000) }); st = x.status || 0; wr = await x.json(); }
      catch (e) { log('⚠ 保存できたか分かりません（' + e.message + '）。ページを読み直して、明細があるかを見てから押してください。', '#d93025'); return; }
      if (wr && wr.code === 0) {
        saved = true;
        log('✅ 追加成功！ 3秒後にリロードします', '#1a7f37');
        setTimeout(() => location.reload(), 3000);
      } else if (st >= 500 || !wr || typeof wr.code !== 'number') {
        log('⚠ 保存できたか分かりません（code=' + (wr && wr.code) + '）。ページを読み直して、明細があるかを見てから押してください。', '#d93025');
      } else {
        log('✗ 保存失敗 code=' + wr.code + ' ' + (wr.user_message || wr.message || ''), '#d93025');
      }
    } catch (e) { log('✗ ' + e.message, '#d93025'); }
    finally { running = false; }
  }

  // --- 起動 ---
  function boot() {
    const job = readJob();
    if (!job) return; // ジョブが無ければ何もしない
    // 編集フォームが描画されるのを少し待つ
    let tries = 0;
    const t = setInterval(() => {
      tries++;
      if ($$('input[type=file]').length || tries > 40) { clearInterval(t); panel(job); }
    }, 500);
  }
  boot();
})();
