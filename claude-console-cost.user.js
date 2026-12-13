// ==UserScript==
// @name         Claude Console Cost → Shopee OS
// @name:ja      【Claude Console】💴 コスト（本当の請求）を取り込む（→ポータル・自動）
// @namespace    https://gucci1119.github.io/shopee-compare/
// @version      0.2.12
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
  const VER = '0.2.12';
  const GAS = 'https://script.google.com/macros/s/AKfycbwbCbQpW0ZrsnWQ4WMX5FXDinIEd8DkVwikbFSjxbkss2NFl72dhZoiLJt-mqUEBLG7yA/exec';
  const log = (...a) => { try { console.log('[console-cost]', ...a); } catch (_) {} };
  function badge(t) { try { let b = document.getElementById('cc-badge'); if (!b) { b = document.createElement('div'); b.id = 'cc-badge'; b.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;background:#111;color:#fff;font:11px/1.4 -apple-system,sans-serif;padding:4px 9px;border-radius:8px;opacity:.85;max-width:60vw'; (document.body || document.documentElement).appendChild(b); } b.textContent = t; } catch (_) {} }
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
  function ccOk_(t) {
    try { const j = JSON.parse(t); return !!(j && j.ok === true && typeof j.days === 'number'); }
    catch (_) { return false; }
  }
  function validCostDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const ms = Date.parse(date + 'T00:00:00.000Z');
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
  }
  function officialCostFile(name) {
    const match = /^claude_api_cost_(\d{4}_\d{2}_\d{2})_to_(\d{4}_\d{2}_\d{2})(?: \(\d+\))?\.csv$/i.exec(name || '');
    if (!match) return null;
    const first = match[1].replace(/_/g, '-'), last = match[2].replace(/_/g, '-');
    return validCostDate(first) && validCostDate(last) && first <= last ? { first, last } : null;
  }
  function matchesSelectedCostRange(file, range) {
    if (range === 'mtd') {
      const today = new Date().toISOString().slice(0, 10);
      return file.first === today.slice(0, 7) + '-01' && file.last <= today;
    }
    const [first, last] = range.split('~');
    return !validCostDate(first) || !validCostDate(last) || (file.first === first && file.last === last);
  }
  // Console's Cost export produces a Blob and clicks a download link.
  // Ordinary JSON responses and other Console downloads stay with the page.
  const blobs = new Map(), originalObjectUrl = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = function (blob) {
    const url = originalObjectUrl.apply(this, arguments);
    if (isCostPage() && blob && /csv|text|octet/i.test(blob.type || '')) blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = function (url) {
    blobs.delete(url);
    return originalRevoke.apply(this, arguments);
  };
  const originalAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    const href = String(this.href || ''), blob = blobs.get(href);
    const file = blob && isCostPage() ? officialCostFile(this.download) : null;
    const range = costRange();
    if (!file || !matchesSelectedCostRange(file, range)) return originalAnchorClick.apply(this, arguments);
    blobs.delete(href);
    const wasAutomatic = pendingExport?.range === range;
    if (wasAutomatic) clearPendingExport();
    retryWhenVisible = false;
    if (retriedOnVisibility && exportTimer) {
      clearTimeout(exportTimer);
      exportTimer = 0;
    }
    blob.text().then(text => handleCsv(text, file, range, wasAutomatic)).catch(() => {
      if (wasAutomatic) recordAutomaticExport('csv_unreadable');
      badge('⚠ 料金CSVを読めませんでした');
    });
  };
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
      if (!validCostDate(date) || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(amount)) return [];
      const usd = Number(amount);
      if (!Number.isFinite(usd)) return [];
      rows.push({ d: date, model: row[iM], type: iT >= 0 ? (row[iT] || 'cost') : 'cost', usd });
    }
    return rows;
  }
  let pendingExport = null;
  function clearPendingExport() {
    if (pendingExport) clearTimeout(pendingExport.timer);
    pendingExport = null;
  }
  function recordAutomaticExport(status) {
    // 料金や認証情報を含まない実行段階だけを残す。
    try { localStorage.setItem('cc_last_auto_export', JSON.stringify({ at: Date.now(), ver: VER, status })); } catch (_) {}
  }
  async function handleCsv(text, file, range, wasAutomatic) {
    const rows = parseCsv(text);
    if (!rows.length || rows.some(row => row.d < file.first || row.d > file.last)) {
      if (wasAutomatic) recordAutomaticExport('csv_invalid');
      badge('⚠ 料金CSVの列・対象期間・金額を確認できません。取り込みは保留です');
      return;
    }
    const days = [...new Set(rows.map(r => r.d))].sort();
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
      button.getClientRects().length && !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true' &&
      /エクスポート|Export/i.test([button.textContent, button.getAttribute('aria-label'), button.title].join(' ')));
    if (!button) return false;
    clearPendingExport();
    const attempt = { range: costRange(), timer: 0, startedHidden: document.hidden };
    pendingExport = attempt;
    attempt.timer = setTimeout(() => {
      if (pendingExport !== attempt) return;
      pendingExport = null;
      recordAutomaticExport('csv_not_received');
      badge('⚠ エクスポート後に料金CSVを受け取れませんでした');
      deferExportRetry(attempt.startedHidden || document.hidden);
    }, 45000);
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
  function isCostPage() { return /\/cost\/?$/.test(location.pathname); }
  function costRange() { return new URLSearchParams(location.search).get('range') || 'mtd'; }
  function afterCsvSaved(range, days) {
    if (!isCostPage() || costRange() !== range) return;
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
  let retryWhenVisible = false, retriedOnVisibility = false;
  function resumeExportWhenVisible() {
    if (!retryWhenVisible || document.hidden || !isCostPage()) return;
    retryWhenVisible = false;
    retriedOnVisibility = true;
    startExportPolling();
  }
  function deferExportRetry(wasHidden) {
    if (!wasHidden || retriedOnVisibility) return;
    retryWhenVisible = true;
    resumeExportWhenVisible();
  }
  function startExportPolling() {
    const startedHidden = document.hidden;
    let checks = 0;
    function pollExport() {
      exportTimer = 0;
      if (clickExport()) return;
      if (++checks >= 21) {
        recordAutomaticExport('button_unavailable');
        badge('⚠ エクスポートボタンを操作できませんでした');
        deferExportRetry(startedHidden || document.hidden);
        return;
      }
      exportTimer = setTimeout(pollExport, 1500);
    }
    exportTimer = setTimeout(pollExport, 7500);
  }
  function scheduleAutomaticExport() {
    const route = isCostPage() ? `${location.pathname}?range=${costRange()}` : '';
    if (route === scheduledCost) return;
    scheduledCost = route;
    clearTimeout(exportTimer);
    exportTimer = 0;
    clearPendingExport();
    retryWhenVisible = false;
    retriedOnVisibility = false;
    if (!route) return;
    try {
      if (costRange() === 'mtd') {
        sessionStorage.removeItem('cc_auto_prev');
        const skip = sessionStorage.getItem('cc_skip_mtd_export');
        sessionStorage.removeItem('cc_skip_mtd_export');
        if (skip === new Date().toISOString().slice(0, 10)) return;
      }
    } catch (_) {}
    startExportPolling();
  }
  if (document.readyState === 'complete') scheduleAutomaticExport();
  else window.addEventListener('load', scheduleAutomaticExport, { once: true });
  // Console 内の移動では load が再発火しない。確定した履歴から表示中の範囲を照合する。
  window.navigation?.addEventListener('currententrychange', scheduleAutomaticExport);
  document.addEventListener('visibilitychange', resumeExportWhenVisible);
  /* 6時間ごとに読み直す（コスト画面を開きっぱなしにしておく。タブが裏でも reload は効く） */
  setInterval(() => { try { if (isCostPage()) location.reload(); } catch (_) {} }, 6 * 3600 * 1000);
  window.addEventListener('DOMContentLoaded', () => badge('🧾 Console の実績：コスト画面の読み込みを待っています（v' + VER + '）'));
})();
