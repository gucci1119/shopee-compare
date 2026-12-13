// ==UserScript==
// @name         Claude Console Cost → Shopee OS
// @name:ja      【Claude Console】💴 コスト（本当の請求）を取り込む（→ポータル・自動）
// @namespace    https://gucci1119.github.io/shopee-compare/
// @version      0.2.10
// @updateURL    https://gucci1119.github.io/shopee-compare/claude-console-cost.meta.js
// @downloadURL  https://gucci1119.github.io/shopee-compare/claude-console-cost.user.js
// @description  platform.claude.com のコスト画面で「エクスポート」を自動で押し、CSV の中身（ダウンロードはしない）を日×モデル×種別の USD にして Shopee OS（GAS ai_actual_ingest）へ送る。6時間ごとに自動で読み直し、未取込の前月分も保存を確認する。
// @match        https://platform.claude.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
(function () {
  'use strict';
  /* ★2026-10-29 取り込みの鍵（GAS の INGEST_KEY）。鍵はコードに書かない＝このサイトの localStorage 'smd_ingest_key' に置く（入れ直しで消えない）。無ければ空で送る（GAS が必須にするまでは通る） */
  const smdIk_ = () => { try { return localStorage.getItem('smd_ingest_key') || ''; } catch (_) { return ''; } };
  /* 鍵を入れるリンク（Drive の「取り込みの鍵を入れる.html」）から来た時は、URL の #smd_ik=… をこのサイトの localStorage に置いて、URL から消す */
  try { const _m = String(location.hash || '').match(/smd_ik=([A-Za-z0-9_-]{24,80})/); if (_m) { localStorage.setItem('smd_ingest_key', _m[1]); history.replaceState(null, '', location.pathname + location.search); } } catch (_) {}
  const VER = '0.2.10';
  const GAS = 'https://script.google.com/macros/s/AKfycbwbCbQpW0ZrsnWQ4WMX5FXDinIEd8DkVwikbFSjxbkss2NFl72dhZoiLJt-mqUEBLG7yA/exec';
  const log = (...a) => { try { console.log('[console-cost]', ...a); } catch (_) {} };
  function badge(t) { try { let b = document.getElementById('cc-badge'); if (!b) { b = document.createElement('div'); b.id = 'cc-badge'; b.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;background:#111;color:#fff;font:11px/1.4 -apple-system,sans-serif;padding:4px 9px;border-radius:8px;opacity:.85;max-width:60vw'; (document.body || document.documentElement).appendChild(b); } b.textContent = t; } catch (_) {} }
  let sentSig = '', rawSent = false;
  /* 応答の中から「日付＋モデル＋コスト」の行を汎用に拾う（形が変わっても落ちにくいように、キー名で探す） */
  const DATE_KEYS = ['usage_date_utc', 'date', 'day', 'usage_date', 'bucket', 'starting_at', 'start_time', 'timestamp'];
  const COST_KEYS = ['cost_usd', 'cost', 'amount_usd', 'total_cost', 'usd', 'amount', 'cost_cents'];
  const MODEL_KEYS = ['model', 'model_name', 'model_id'];
  const TYPE_KEYS = ['token_type', 'usage_type', 'cost_type', 'type'];
  const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k]; return null; };
  const toDate = v => { if (v == null) return ''; const s = String(v); const m = s.match(/^(\d{4}-\d{2}-\d{2})/); if (m) return m[1]; const n = Number(v); if (isFinite(n) && n > 1e9) return new Date(n > 1e12 ? n : n * 1000).toISOString().slice(0, 10); return ''; };
  function harvest(obj, out, depth) {
    if (!obj || depth > 7) return;
    if (Array.isArray(obj)) { obj.forEach(x => harvest(x, out, depth + 1)); return; }
    if (typeof obj !== 'object') return;
    const d = toDate(pick(obj, DATE_KEYS)), c = pick(obj, COST_KEYS);
    if (d && c != null && isFinite(Number(c))) {
      let usd = Number(c); if (obj.cost_cents != null && obj.cost_usd == null && obj.cost == null) usd = usd / 100;
      out.push({ d, model: String(pick(obj, MODEL_KEYS) || 'Claude'), type: String(pick(obj, TYPE_KEYS) || 'cost'), usd });
    }
    Object.keys(obj).forEach(k => { const v = obj[k]; if (v && typeof v === 'object') harvest(v, out, depth + 1); });
  }
  /* ★v0.2.4（2026-11-07 事業本部）：11/7 22:00 に「Failed to fetch (script.google.com)」で1回失敗すると、次の自動の読み直し（6時間後）まで止まっていた（読み直したら送れた＝一時的な失敗）。
     通信の失敗（返事が無い）だけ 30秒あけて最大3回送り直す。返事が来て中身が違う時は送り直さない（同じ物を何度も書かない） */
  async function post(payload) {
    const body = JSON.stringify(Object.assign({}, payload, { ik: smdIk_(), ver: VER }));
    let last = null;
    for (let i = 0; i < 4; i++) {
      if (i) { badge('⏳ 送れなかったので ' + (i * 30) + '秒後にもう一度送ります（' + i + '/3）'); await new Promise(r => setTimeout(r, 30000)); }
      try { const r = await fetch(GAS, { method: 'POST', mode: 'cors', credentials: 'omit', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body }); return await r.text(); }
      catch (e) { last = e; }
    }
    throw last || new Error('送れませんでした');
  }
  async function handle(url, text) {
    if (!text || text.length < 20) return;
    let j = null; try { j = JSON.parse(text); } catch (_) { return; }
    const rows = []; harvest(j, rows, 0);
    const u = String(url || '');
    if (!rows.length) { if (!rawSent && /cost|usage|billing|spend/i.test(u)) { rawSent = true; try { await post({ action: 'ai_actual_ingest', ver: VER, url: u, raw: text.slice(0, 60000) }); badge('🧾 形の確認用に応答を送りました（' + u.replace(/^https?:\/\/[^/]+/, '').slice(0, 60) + '）'); } catch (_) {} } return; }
    const sig = JSON.stringify(rows).length + '|' + rows[0].d + '|' + rows[rows.length - 1].d + '|' + rows.length;
    if (sig === sentSig) return; sentSig = sig;
    const byDay = {}; rows.forEach(r => { byDay[r.d] = (byDay[r.d] || 0) + r.usd; });
    const days = Object.keys(byDay).sort();
    badge('🧾 送信中… ' + rows.length + '行・' + days.length + '日');
    try {
      const t = await post({ action: 'ai_actual_ingest', ver: VER, url: u, rows, raw: rawSent ? '' : text.slice(0, 20000) }); rawSent = true;
      if (ccOk_(t)) badge('🧾 Console の実績を送りました：' + days[0] + '〜' + days[days.length - 1] + '・$' + rows.reduce((a, r) => a + r.usd, 0).toFixed(2) + '（' + new Date().toTimeString().slice(0, 5) + '）');
      else badge('⚠ 送れませんでした（返事が違う）：' + t.slice(0, 80));
    } catch (e) { badge('⚠ 送れませんでした：' + String(e && e.message || e).slice(0, 80)); }
  }
  /* ★v0.2.6（2026-11-21 05・全体レビュー 中17）：ok:true の文字だけでは、POST が GET に化けて doGet の ok が返った時も「送った」になる＝ai_actual_ingest の返事（days の数）まで見る */
  function ccOk_(t) { try { const j = JSON.parse(t); return !!(j && j.ok === true && typeof j.days === 'number'); } catch (_) { return false; } }
  /* fetch と XHR の両方を横取り（ページがどちらで取るか分からない） */
  const of = window.fetch; window.fetch = async function (input, init) { const res = await of.apply(this, arguments); try { const u = typeof input === 'string' ? input : (input && input.url) || ''; if (/platform\.claude\.com|anthropic\.com|claude\.com/.test(u) && !/\.(js|css|png|svg|woff2?)(\?|$)/.test(u)) { res.clone().text().then(t => handle(u, t)).catch(() => {}); } } catch (_) {} return res; };
  const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__ccu = String(u); return oo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () { const self = this; self.addEventListener('load', () => { try { handle(self.__ccu, self.responseText); } catch (_) {} }); return os.apply(this, arguments); };
  /* ★v0.2.0 ページは Next.js の RSC で描くので JSON の応答が無い。代わりに「エクスポート」ボタンが作る CSV（blob）を横取りして、ファイルは落とさずに中身だけ読む。
     URL.createObjectURL で blob を控え、download 付きの <a> の click を止めて中身を読む */
  const blobs = new Map(); const ocu = URL.createObjectURL;
  URL.createObjectURL = function (b) { const u = ocu.apply(this, arguments); try { if (b && (b.type || '').match(/csv|text|octet/)) blobs.set(u, b); } catch (_) {} return u; };
  const oclick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { try { const h = String(this.href || ''); if (this.download != null && this.download !== '' && h.startsWith('blob:') && blobs.has(h)) { const b = blobs.get(h); b.text().then(t => handleCsv(this.download, t)).catch(() => {}); return; } } catch (_) {} return oclick.apply(this, arguments); };
  function parseCsv(text) {
    const input = String(text || '').replace(/^\uFEFF/, '');
    const table = [];
    const field = /"((?:[^"]|"")*)"|([^",\r\n]*)/y;
    let offset = 0;
    while (offset < input.length) {
      const row = [];
      for (;;) {
        field.lastIndex = offset;
        const cell = field.exec(input);
        if (!cell) return [];
        row.push(cell[1] === undefined ? cell[2] : cell[1].replace(/""/g, '"'));
        offset = field.lastIndex;
        if (input[offset] !== ',') break;
        offset++;
      }
      if (offset < input.length && input[offset] !== '\r' && input[offset] !== '\n') return [];
      if (row.some(cell => cell.trim())) table.push(row);
      offset += input.startsWith('\r\n', offset) ? 2 : 1;
    }
    if (table.length < 2) return [];
    const head = table.shift();
    if (new Set(head).size !== head.length) return [];
    const iD = head.indexOf('usage_date_utc');
    const iM = head.indexOf('model');
    const iT = head.indexOf('token_type');
    const iC = head.indexOf('cost_usd');
    if (iD < 0 || iM < 0 || iC < 0) return [];
    const rows = [];
    for (const row of table) {
      if (row.length !== head.length) return [];
      const date = row[iD];
      const amount = row[iC].trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(amount)) return [];
      const dateMs = Date.parse(date + 'T00:00:00.000Z');
      const usd = Number(amount);
      if (!Number.isFinite(dateMs) || new Date(dateMs).toISOString().slice(0, 10) !== date ||
          !Number.isFinite(usd)) return [];
      rows.push({ d: date, model: row[iM], type: iT >= 0 ? (row[iT] || 'cost') : 'cost', usd });
    }
    return rows;
  }
  let automaticExportRequested = false;
  function recordAutomaticExport(status) {
    // 料金や認証情報を含まない実行段階だけを残す。
    try { localStorage.setItem('cc_last_auto_export', JSON.stringify({ at: Date.now(), ver: VER, status })); } catch (_) {}
  }
  async function handleCsv(name, text) {
    const wasAutomatic = automaticExportRequested;
    automaticExportRequested = false;
    const rows = parseCsv(text);
    if (!rows.length) {
      if (wasAutomatic) recordAutomaticExport('csv_invalid');
      badge('⚠ 料金CSVの列・日付・金額を確認できません。取込しませんでした（' + String(name) + '）');
      return;
    }
    const days = [...new Set(rows.map(r => r.d))].sort();
    const range = costRange();
    if (wasAutomatic) recordAutomaticExport('sending');
    badge('🧾 送信中… ' + rows.length + '行・' + days.length + '日');
    try {
      const t = await post({ action: 'ai_actual_ingest', ver: VER, url: location.href, rows });
      if (csvSaved(t, days.length)) {
        if (wasAutomatic) recordAutomaticExport('saved');
        badge('🧾 Console の実績を送りました：' + days[0] + '〜' + days[days.length - 1] + '・$' + rows.reduce((a, r) => a + r.usd, 0).toFixed(2) + '（' + new Date().toTimeString().slice(0, 5) + '）');
        try { localStorage.setItem('cc_last_ok', String(Date.now())); } catch (_) {}
        afterCsvSaved(range, days);
      } else {
        if (wasAutomatic) recordAutomaticExport('receipt_unconfirmed');
        badge('⚠ 保存を確認できませんでした：' + t.slice(0, 80));
      }
    } catch (e) {
      if (wasAutomatic) recordAutomaticExport('send_failed');
      badge('⚠ 送れませんでした：' + String(e && e.message || e).slice(0, 80));
    }
  }
  /* ★v0.2.1 エクスポートのボタンは文字が無く aria-label だけ（実測）＝textContent では見つからなかった */
  function clickExport() {
    const button = [...document.querySelectorAll('button')].find(button =>
      !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true' &&
      /エクスポート|Export/i.test([button.textContent, button.getAttribute('aria-label'), button.title].join(' ')));
    if (!button) return false;
    automaticExportRequested = true;
    recordAutomaticExport('requested');
    button.click();
    return true;
  }
  function prevMonthRange() { const n = new Date(); const y = n.getUTCFullYear(), m = n.getUTCMonth(); const f = new Date(Date.UTC(y, m - 1, 1)), l = new Date(Date.UTC(y, m, 0)); const s = d => d.toISOString().slice(0, 10); return s(f) + '~' + s(l); }
  function csvSaved(text, expectedDays) {
    if (!ccOk_(text)) return false;
    const receipt = JSON.parse(text);
    return receipt.days === expectedDays && !(receipt.skipped && receipt.skipped.length);
  }
  function costRange() { return new URLSearchParams(location.search).get('range') || 'mtd'; }
  function afterCsvSaved(range, days) {
    if (!/\/cost/.test(location.pathname) || costRange() !== range) return;
    const previous = prevMonthRange();
    const [first, last] = previous.split('~');
    try {
      if (range === previous && days.every(day => day >= first && day <= last)) {
        // 旧版の「開いた」印とは分け、GASが全対象日を保存した時だけ確定する。
        localStorage.setItem('cc_prev_saved', previous);
        if (sessionStorage.getItem('cc_auto_prev') === range) {
          sessionStorage.removeItem('cc_auto_prev');
          sessionStorage.setItem('cc_skip_mtd_export', new Date().toISOString().slice(0, 10));
          location.replace(location.pathname + '?range=mtd');
        }
      } else if (range === 'mtd' && smdIk_() && localStorage.getItem('cc_prev_saved') !== previous) {
        // 月初に止まっていた場合も、今月の保存が戻った回で前月を取り込む。
        sessionStorage.setItem('cc_auto_prev', previous);
        location.replace(location.pathname + '?range=' + previous);
      }
    } catch (_) {}
  }
  let scheduledCost = '', exportTimer = 0;
  function scheduleAutomaticExport() {
    const route = /\/cost\/?$/.test(location.pathname) ? `${location.pathname}?range=${costRange()}` : '';
    if (route === scheduledCost) return;
    scheduledCost = route;
    clearTimeout(exportTimer);
    if (!route) return;
    try {
      if (costRange() === 'mtd') {
        sessionStorage.removeItem('cc_auto_prev');
        const skip = sessionStorage.getItem('cc_skip_mtd_export');
        sessionStorage.removeItem('cc_skip_mtd_export');
        if (skip === new Date().toISOString().slice(0, 10)) return;
      }
    } catch (_) {}
    let n = 0;
    function pollExport() {
      if (clickExport()) return;
      if (++n >= 21) {
        recordAutomaticExport('button_unavailable');
        badge('⚠ エクスポートボタンを操作できませんでした');
        return;
      }
      exportTimer = setTimeout(pollExport, 1500);
    }
    exportTimer = setTimeout(pollExport, 7500);
  }
  if (document.readyState === 'complete') scheduleAutomaticExport();
  else window.addEventListener('load', scheduleAutomaticExport, { once: true });
  // Console 内の移動では load が再発火しない。確定した履歴から表示中の範囲を照合する。
  window.navigation?.addEventListener('currententrychange', scheduleAutomaticExport);
  /* 6時間ごとに読み直す（コスト画面を開きっぱなしにしておく。タブが裏でも reload は効く） */
  setInterval(() => { try { if (/\/cost/.test(location.pathname)) location.reload(); } catch (_) {} }, 6 * 3600 * 1000);
  window.addEventListener('DOMContentLoaded', () => badge('🧾 Console の実績：コスト画面の読み込みを待っています（v' + VER + '）'));
})();
