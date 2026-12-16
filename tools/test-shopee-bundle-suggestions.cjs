const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const start = html.indexOf('  const SHOPEE_BUNDLE_GAMES =');
const end = html.indexOf('  function drawListingStatus()', start);
assert(start > 0 && end > start);
const { suggest, render } = vm.runInNewContext(html.slice(start, end)
  + '\n({ suggest: shopeeBundleSuggestions, render: shopeeBundleSuggestionsHtml })', {
  SPREAD_LIMIT: { BR: 4 }, PRICE_CEIL: { VN: 909090 },
  esc: String, av: String, regionByCc: () => ({ cur: '₱' }), state: { accounts: [] }
});

const software = (cc = 'PH') => ({
  cc, shop_id: '100', item_id: '200', status: 1, name: 'Used Pokémon Main RPG Games Nintendo Switch',
  models: [
    { n: "Switch:Let's Go, Pikachu!", id: '1', price: 3005, stock: 1, img: 'pikachu' },
    { n: "Switch:Let's Go! Eevee", id: '2', price: 3005, stock: 1, img: 'eevee' },
    { n: 'GB:Yellow Pikachu', id: '3', price: 1178, stock: 2, img: 'yellow' }
  ]
});
const accessory = (cc = 'PH') => ({
  cc, shop_id: '100', item_id: '201', status: 1, name: 'Used Monster Ball Plus / Pokémon GO Plus / Pokémon GO Plus +',
  models: [
    { n: 'Monster Ball Plus', price: 2658, stock: 3 },
    { n: 'Pokémon GO Plus +', price: 500, stock: 10 }
  ]
});

test('suggests each Switch game once, including when search hides the accessory', () => {
  const game = software();
  const candidates = suggest([game, accessory()], new Set([game]));
  assert.equal(candidates.length, 2);
  for (const row of candidates) {
    assert.equal(row.total, 5663);
    assert.equal(row.range.max, 5890);
    assert.equal(row.reasons.length, 0);
  }
  const markup = render(candidates);
  assert.equal((markup.match(/class="[^"]*lst-bundle-edit/g) || []).length, 2);
  assert.match(markup, /data-id="200".*data-game="eevee"/);
});

test('excludes GO Plus, cases, other stores and existing sets', () => {
  const game = software();
  const otherStore = { ...accessory(), shop_id: '101' };
  const goOnly = { ...accessory(), models: [accessory().models[1]] };
  const pouch = { ...accessory(), parent_sku: 'MONSTER_BALL_PLUS_POKEMON',
    name: 'Hard pouch for Monster Ball Plus', models: [], stock: 4, price_min: 850 };
  const existing = { ...game, item_id: '202', name: 'Pokémon Pikachu and Poké Ball Plus', models: [], status: 8 };
  const candidates = suggest([game, goOnly, otherStore, pouch, existing], new Set([game]));
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].game.key, 'eevee');
  assert(candidates[0].reasons.includes('同じ店舗に対応コントローラーの出品なし'));
  assert.doesNotMatch(render(candidates), /lst-bundle-edit/);
});

test('blocks missing photos, zero stock and the applicable local price limits', () => {
  const br = software('BR');
  const brBall = accessory('BR');
  br.models[1].img = '';
  brBall.models[0].stock = 0;
  const failures = suggest([br, brBall], new Set([br]))[0].reasons;
  assert(failures.includes('コントローラーの出品在庫なし'));
  assert(failures.includes('既存明細に画像の欠けあり'));
  assert(failures.includes('既存カタログの価格幅を確認'));
  const vn = software('VN');
  const vnBall = accessory('VN');
  vn.models.forEach(model => { model.price *= 200; });
  vnBall.models[0].price = 400000;
  assert(suggest([vn, vnBall], new Set([vn]))[0].reasons.includes('国の価格上限超え'));
});

test('blocks full catalogs and ignores results excluded by current filters', () => {
  const game = software();
  game.models.push(...Array.from({ length: 97 }, (_, i) => ({ n: 'Game ' + i, price: 2000, img: 'game' })));
  assert(suggest([game, accessory()], new Set([game]))[0].reasons.includes('既存カタログの明細枠が満杯'));
  assert.equal(suggest([game, accessory()], new Set()).length, 0);
});

test('shows the entry point with no visible suggestions and can include other listings', () => {
  const game = software();
  const listings = [game, accessory()];
  const filtered = render(suggest(listings, new Set()), true, false);
  assert.match(filtered, /セット売りの提案/);
  assert.match(filtered, /現在の絞り込みに候補はありません/);
  assert.match(filtered, /id="lst-bundle-scope"[^>]*aria-pressed="false"/);
  assert.doesNotMatch(filtered, /lst-bundle-edit/);

  const expanded = render(suggest(listings, new Set(listings)), true, true);
  assert.match(expanded, /id="lst-bundle-scope"[^>]*aria-pressed="true"/);
  assert.equal((expanded.match(/class="[^"]*lst-bundle-edit/g) || []).length, 2);
  const withoutFilters = render([], false, false);
  assert.match(withoutFilters, /セット売りの提案/);
  assert.doesNotMatch(withoutFilters, /lst-bundle-scope/);
});

