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
  esc: String, av: String, itemImgUrl_: id => 'https://cdn.example/' + id,
  regionByCc: () => ({ cur: '₱' }), state: { accounts: [] }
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
    { n: 'Monster Ball Plus', price: 2658, stock: 3, img: 'ball' },
    { n: 'Pokémon GO Plus +', price: 500, stock: 10 }
  ]
});

test('suggests each Switch game once using inventory from the same shop', () => {
  const game = software();
  const candidates = suggest([game, accessory()]);
  assert.equal(candidates.length, 2);
  for (const row of candidates) {
    assert.equal(row.total, 5663);
    assert.equal(row.range.max, 5890);
    assert.equal(row.reasons.length, 0);
  }
  const markup = render(candidates);
  assert.equal((markup.match(/class="[^"]*lst-bundle-edit/g) || []).length, 2);
  assert.match(markup, /data-id="200".*data-game="eevee"/);
  assert.match(markup, /cdn\.example\/eevee/);
  assert.match(markup, /cdn\.example\/ball/);
});

test('excludes GO Plus, cases, other stores and existing sets', () => {
  const game = software();
  const otherStore = { ...accessory(), shop_id: '101' };
  const goOnly = { ...accessory(), models: [accessory().models[1]] };
  const pouch = { ...accessory(), parent_sku: 'MONSTER_BALL_PLUS_POKEMON',
    name: 'Hard pouch for Monster Ball Plus', models: [], stock: 4, price_min: 850 };
  const existing = { ...game, item_id: '202', name: 'Pokémon Pikachu and Poké Ball Plus', models: [], status: 8 };
  const candidates = suggest([game, goOnly, otherStore, pouch, existing]);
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
  const failures = suggest([br, brBall])[0].reasons;
  assert(failures.includes('コントローラーの出品在庫なし'));
  assert(failures.includes('既存明細に画像の欠けあり'));
  assert(failures.includes('既存カタログの価格幅を確認'));
  const vn = software('VN');
  const vnBall = accessory('VN');
  vn.models.forEach(model => { model.price *= 200; });
  vnBall.models[0].price = 400000;
  assert(suggest([vn, vnBall])[0].reasons.includes('国の価格上限超え'));
});

test('blocks full catalogs and shows a clear empty state', () => {
  const game = software();
  game.models.push(...Array.from({ length: 97 }, (_, i) => ({ n: 'Game ' + i, price: 2000, img: 'game' })));
  assert(suggest([game, accessory()])[0].reasons.includes('既存カタログの明細枠が満杯'));
  assert.match(render(suggest([])), /role="status">候補はありません/);
});

test('opens the independent mode and prepares the selected variation despite listing filters', async () => {
  assert.match(html, /\['list'[^\n]+\n\s*\['bundle', 'セット売りの提案', \['bundle'\]\]/);
  assert.match(html, /else if \(tab === 'bundle'\) renderShopeeBundleSuggestions\(\)/);
  const game = software();
  const events = [];
  const button = {
    dataset: { cc: 'PH', shop: '100', id: '200', game: 'eevee' },
    addEventListener(event, fn) { assert.equal(event, 'click'); events.push(fn); },
  };
  const kit = {};
  const host = { innerHTML: '', querySelector: selector => {
    assert.equal(selector, '[data-bundle-kit]');
    return kit;
  }, querySelectorAll: selector => {
    if (selector === '.lst-bundle-part' || selector === '.lst-bundle-publish' || selector === '.lst-bundle-kit-seed') return [];
    assert.equal(selector, '.lst-bundle-edit');
    return [button];
  } };
  const lst = { tab: 'bundle', loaded: false, acct: 'another-shop', search: 'unrelated' };
  const opened = [];
  const renderStart = html.indexOf('  async function renderShopeeBundleSuggestions()');
  const renderEnd = html.indexOf('  function drawListingStatusInner()', renderStart);
  assert(renderStart > 0 && renderEnd > renderStart);
  const openMode = vm.runInNewContext(html.slice(renderStart, renderEnd) + '\nrenderShopeeBundleSuggestions', {
    document: { getElementById: id => { assert.equal(id, 'list-bundle'); return host; } },
    lst, state: { marketplaceMode: 'shopee' }, ensureListings: async () => {
      lst.byCc = { PH: [game, accessory()] };
      lst.loaded = true;
    },
    accountTargets: () => [{cc:'PH'}], shopeeBundleSuggestions: suggest, shopeeBundleSuggestionsHtml: render,
    renderBundleKit: (target, rows) => { assert.equal(target, kit); assert.equal(rows.length, 2); },
    regionByCc: () => ({ host: 'seller.shopee.ph' }), openCatalogEditor: (...args) => opened.push(args),
  });
  await openMode();
  assert.match(host.innerHTML, /セット売りの提案/);
  assert.equal((host.innerHTML.match(/class="[^"]*lst-bundle-edit/g) || []).length, 2);
  assert.equal((host.innerHTML.match(/class="[^"]*lst-bundle-publish/g) || []).length, 2);
  events[0]();
  assert.equal(opened.length, 1);
  assert.equal(opened[0][2], '200');
  assert.equal(opened[0][4].game.key, 'eevee');
});

test('recalculates the same shop bundle and replaces the photo when an alternative is selected', () => {
  const first = accessory();
  const second = { ...accessory(), item_id: '202', models: [{ n: 'Monster Ball Plus', price: 2770, stock: 1, img: 'other-ball' }] };
  const otherShop = { ...second, shop_id: '102', item_id: '203' };
  const rows = [software(), first, second, otherShop];
  const selections = new Map([['PH:100:eevee', { ball: '202:Monster Ball Plus' }]]);
  const result = suggest(rows, selections).find(candidate => candidate.game.key === 'eevee');
  assert.equal(result.total, 5775);
  assert.equal(result.ball.row.item_id, '202');
  assert.equal(result.balls.length, 2);
  assert.match(render([result]), /cdn\.example\/other-ball/);
  assert.doesNotMatch(render([result]), /203:Monster Ball Plus/);
});

test('one-click publishing checks both source items and verifies the written model without retrying an ambiguous write', async () => {
  const source = software();
  const controller = accessory();
  controller.models[0].id = 'ball-1';
  const suggestion = suggest([source, controller]).find(candidate => candidate.game.key === 'eevee');
  const asLive = model => ({
    id: model.id, name: model.n, img: model.img, stock: model.stock, price: model.price,
  });
  const primary = { item_status: 'NORMAL', std_tier_variation_list: [{}], model_list: source.models.map(asLive) };
  const ballInfo = { item_status: 'NORMAL', std_tier_variation_list: [{}], model_list: controller.models.map(asLive) };
  const start = html.indexOf('  async function publishShopeeBundleSuggestion(');
  const end = html.indexOf('  async function renderShopeeBundleSuggestions()', start);
  assert(start > 0 && end > start);
  const writes = [];
  const photos = [];
  let found = false;
  let publishedStock = 1;
  const publish = vm.runInNewContext(html.slice(start, end) + '\npublishShopeeBundleSuggestion', {
    settings: { writeToken: 'fixture', openapiUrl: 'https://example.invalid/' },
    guardWriteCountries: async () => ({ok: true}), getItemCached: async (cc, item, shop, fresh) => {
      assert.equal(cc, 'PH');
      assert.equal(shop, '100');
      assert(fresh);
      if (item === '201') return ballInfo;
      assert.equal(item, '200');
      return found ? { ...primary, model_list: [...primary.model_list, { name: 'Eevee + Poké Ball Plus', img: 'published-image', price: 5663, stock: publishedStock }] } : primary;
    },
    modelName: model => model.name, modelStock: model => model.stock, modelPrice: model => model.price,
    bundleGame: name => name.includes('eevee') ? { key: 'eevee' } : null,
    bundleContainsSet: name => name === 'Eevee + Poké Ball Plus',
    bundleName: value => value.toLowerCase(), bundleBall: name => name.includes('ball plus'),
    bundlePriceRange: () => ({ min: 1000, max: 5890 }), autoSku: () => 'BUNDLE_EEVEE',
    shopeeBundlePhoto: async images => { photos.push([...images]); return 'combined-photo'; },
    openapiAddVariation: async (...args) => { writes.push(args); found = true; throw new Error('response lost'); },
  });
  const output = await publish(suggestion, () => {});
  assert.equal(output.already, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][2].price, 5663);
  assert.equal(writes[0][2].stock, 1);
  assert.equal(output.stock, 1);
  assert.deepEqual(photos[0], ['eevee', 'ball']);
  publishedStock = 0;
  const existing = await publish(suggestion, () => {});
  assert.equal(existing.already, true);
  assert.equal(existing.stock, 0);
  assert.equal(writes.length, 1);
  ballInfo.model_list[0].stock = 0;
  found = false;
  await assert.rejects(publish(suggestion, () => {}), /在庫切れ/);
  assert.equal(writes.length, 1);
});

test('starts with ten slots and hands off an existing item and supplier product once two slots are ready', async () => {
  const state = {accounts: []}, lst = {};
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) elements.set(key, { focus() {}, querySelector: selector => element(key + ' ' + selector) });
    return elements.get(key);
  };
  const searches = ['listing', 'supplier', 'url'].map(kind => ({dataset: {kitSearch: kind}}));
  const modes = ['listing', 'supplier', 'url'].map(mode => ({dataset: {kitMode: mode}}));
  const slots = ['0', '1'].map(slot => ({dataset: {slot}}));
  const inputTitle = {dataset: {kitTitle: '1'}};
  const inputCost = {dataset: {kitCost: '1'}};
  const handoffs = [];
  let finishSupplierSearch;
  const pick = {dataset: {kitPick: '0'}};
  const host = { innerHTML: '', querySelector: element, querySelectorAll: key => ({
    '[data-kit-search]': searches, '[data-kit-mode]': modes, '[data-kit-pick]': [pick],
    '[data-slot]': slots, '[data-kit-title]': [inputTitle], '[data-kit-cost]': [inputCost],
  }[key] || []),
  };
  const start = html.indexOf('  function bundleKitParts(');
  const end = html.indexOf('  async function openBundleKitDraft(', start);
  assert(start > 0 && end > start);
  const {draw, validLink} = vm.runInNewContext(html.slice(start, end) + '\n({draw:renderBundleKit,validLink:bundleKitLink})', {
    lst, state, URL, esc: String, av: String, hrefOk: String, itemImgUrl_: String,
    bulkModels: row => row.models || [], bundleName: value => String(value || '').toLowerCase(),
    bundlePartKey: part => part.row.item_id + ':' + (part.model.id || part.model.n),
    regionByCc: () => ({cur:'₱'}), acctLabel: () => 'PH main store', sourcingKeyword: () => '', mercariImg: () => '',
    openapiFetchMeta: async url => {
      assert.match(url, /mercari\.com/);
      return {title: 'Memory card', price: 1200, image: 'photo'};
    },
    srcFetchDeals: () => new Promise(resolve => { finishSupplierSearch = resolve; }),
    openBundleKitDraft: async (parts, shop) => { handoffs.push({parts, shop}); },
  });
  draw(host, [software()]);
  assert.equal((host.innerHTML.match(/data-slot="/g) || []).length, 10);
  assert.match(host.innerHTML, /0 \/ 10 点/);
  assert.match(host.innerHTML, /data-kit-draft disabled/);
  const q = element('[data-kit-query]');
  q.value = 'eevee';
  q.oninput();
  await searches[0].onclick();
  pick.onclick();
  assert.equal(lst.bundleKit.slots[0].type, 'listing');
  modes[2].onclick();
  assert.match(host.innerHTML, /data-kit-mode="url" class="on"/);
  const link = element('[data-kit-url]');
  link.value = 'https://jp.mercari.com/item/m12345';
  link.oninput();
  await searches[2].onclick();
  assert.equal(lst.bundleKit.slots[1].title, 'Memory card');
  assert.equal(lst.bundleKit.slots[1].cost, 1200);
  assert.match(host.innerHTML, /2 \/ 10 点/);
  assert.doesNotMatch(host.innerHTML, /data-kit-draft disabled/);
  assert.match(host.innerHTML, /data-kit-publish disabled/);
  assert.match(host.innerHTML, /購入可能を確認/);
  assert.throws(() => validLink('https://jp.mercari.com.example.org/item/1'));
  const markup = host.innerHTML;
  const draftButton = element('[data-kit-draft]');
  inputTitle.value = '';
  inputTitle.oninput();
  assert.equal(draftButton.disabled, true);
  inputTitle.value = '  Memory card 128 MB  ';
  inputTitle.oninput();
  inputCost.value = '1400';
  inputCost.oninput();
  assert.equal(draftButton.disabled, false);
  assert.equal(host.innerHTML, markup);
  assert.equal(element('[data-slot="1"] b').textContent, 'Memory card 128 MB');
  assert.equal(element('[data-kit-total-cost] b').textContent, '¥' + (1400).toLocaleString());
  await Promise.all([draftButton.onclick(), draftButton.onclick()]);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].parts[1].title, 'Memory card 128 MB');
  assert.equal(handoffs[0].parts[1].cost, 1400);
  assert.equal(handoffs[0].shop.shop_id, '100');

  modes[1].onclick();
  slots[1].onclick();
  const pending = searches[1].onclick();
  slots[0].onclick();
  slots[1].onclick();
  finishSupplierSearch({deals: [{name: 'Late cable', url: 'https://jp.mercari.com/item/m99', price: 500}]});
  await pending;
  assert.equal(lst.bundleKit.results.length, 0);
  assert.doesNotMatch(host.innerHTML, /Late cable/);
});

test('a mixed set publishes once, verifies the official result and keeps costs and sourcing links private', async () => {
  const start = html.indexOf('  function bundleKitLink(');
  const end = html.indexOf('  function renderBundleKit(', start);
  const catalog = { cc: 'PH', shop_id: '100', item_id: '201', name: 'Game' };
  const game = { type: 'listing', row: catalog, model: { id: '1', n: 'Game' }, title: 'Game', img: 'game', cost: 3000 };
  const accessory = { type: 'supplier', url: 'https://jp.mercari.com/item/m123', title: 'Accessory', img: 'accessory',
    cost: 400, sourceConfirmed: true };
  const listing = { cc: 'PH', shop_id: '100' };
  const request = { title: 'Game + Accessory · 2-Item Set', price: 6900, weight: 0.42,
    category: { id: 101087, shopId: '100' }, condition: 'USED' };
  let stock = 0, lostResponse = false, advertised = null, listingSyncs = 0;
  const store = new Map();
  const writes = [];
  const load = (cc, id, shop, fresh) => {
    assert.equal(cc, 'PH');
    assert.equal(shop, '100');
    assert.equal(fresh, true);
    return id === '201' ? { item_status: 'NORMAL', std_tier_variation_list: [{}],
      model_list: [{ id: '1', name: 'Game', img: 'game', stock }] } : advertised;
  };
  const publish = vm.runInNewContext(html.slice(start, end) + '\npublishBundleKit', {
    URL, PRICE_CEIL: {}, settings: { writeToken: 'fixture', openapiUrl: 'https://example.invalid/' },
    lst: { byCc: { PH: [catalog] } }, bundlePartKey: part => part.row.item_id + ':' + part.model.id,
    bundleName: name => name.toLowerCase(), regionByCc: () => ({buyer:'shopee.ph'}),
    localStorage: { getItem: key => store.get(key) }, lsSet(key, value) { store.set(key, value); return true; },
    navigator: { locks: { request(name, fn) { assert.equal(name, 'smdBundlePublish:100'); return fn(); } } },
    shopeeWriteGuard() {}, ensureListings() {}, loadCatFull: async () => ({101087: {hc: 0}}),
    getItemCached: async (...args) => load(...args), modelName: model => model.name, modelStock: model => model.stock,
    openapiFetchMeta: async () => ({status: 200, title: 'Accessory', image: 'accessory'}),
    itemImgUrl_: id => 'https://cdn.example/' + id, openapiUploadImage: async () => 'https://cdn.example/cover',
    shopeeBundleCover: async images => {
      assert.deepEqual([...images], ['https://cdn.example/game', 'https://cdn.example/accessory']);
      return 'data:image/jpeg;base64,AA==';
    },
    async openapiAddItem(input) {
      writes.push(input);
      advertised = { item_status: 'NORMAL', name: input.name, base_price: input.price,
        weight: {value: input.weight}, category_path: [input.category_id], condition: input.condition,
        base_stock: input.stock, image_ids: ['cover-id'], description: input.desc,
        created_at: Math.floor(Date.now() / 1000) };
      if (lostResponse) throw new Error('network timeout');
      return { item_id: '987', shop_id: '100', image_ids: ['cover-id'] };
    },
    autoSku: () => 'BUNDLE_GAME_ACCESSORY', logAct() {},
    async gasCall(input) {
      if (input.action === 'listings_now') {
        listingSyncs++;
        return {shops: 1, log: [{shop_id: '100', cc: 'PH'}]};
      }
      assert.equal(input.action, 'update_item');
      assert.equal(input.item_id, '987');
    },
    async listingsFromDb(fresh) {
      assert(fresh);
      return {PH: [{shop_id:'100', item_id:'987', name:advertised.name}]};
    },
    setTimeout,
  });
  const report = () => {};
  await assert.rejects(publish([game, accessory], listing, request, report), /在庫切れ/);
  assert.equal(writes.length, 0);
  assert.equal(store.size, 0);
  stock = 2;
  await assert.rejects(publish([game, {...accessory, sourceConfirmed: false}], listing, request, report), /購入できる/);
  assert.equal((await publish([game, accessory], listing, request, report)).itemId, '987');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].publish, 1);
  assert.equal(writes[0].stock, 1);
  assert.match(writes[0].images, /^https:\/\/cdn\.example\/cover\n/);
  assert.doesNotMatch(writes[0].desc, /mercari|3000|400/);
  assert.match([...store.values()][0], /mercari/);
  await assert.rejects(publish([game, accessory], listing, {...request, price: 7000}, report), /出品処理済み/);
  assert.equal(writes.length, 1);

  store.clear();
  lostResponse = true;
  await assert.rejects(publish([game, accessory], listing, request, report), /確認だけ行います/);
  assert.equal(writes.length, 2);
  assert.equal((await publish([game, accessory], listing, request, report)).itemId, '987');
  assert.equal(listingSyncs, 1);
  assert.equal(writes.length, 2);

  const [receiptKey, receiptValue] = [...store][0];
  const oldReceipt = { ...JSON.parse(receiptValue), initialStock: 0 };
  delete oldReceipt.verifiedAt;
  store.set(receiptKey, JSON.stringify(oldReceipt));
  advertised.base_stock = 0;
  const existing = await publish([game, accessory], listing, request, report);
  assert.equal(existing.stock, 0);
  assert.equal(writes.length, 2);
});


test('transfers photos and the existing price into the composer and restores saved bundle drafts', async () => {
  const take = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
  const listState = { bundleSources: [] }, lst = {}, settings = {};
  const sources = {};
  const renders = [];
  const { handoff, restore, draft } = vm.runInNewContext(
    take('  async function openBundleKitDraft(', '  async function shopeeBundleCover(')
    + take('  function bundleKitLink(', '  function renderBundleKit(')
    + take('  function listDraftState()', '  // 単品/バリエ モードの表示制御')
    + '\n({handoff: openBundleKitDraft, restore: listApplyState, draft: listDraftState})', {
      listState, lst, settings, URL, REGIONS: [{ cc: 'PH' }, { cc: 'BR' }],
      itemImgUrl_: path => 'https://cdn.example/' + path,
      shopeeBundleCover: async () => 'data:image/jpeg;base64,AA==',
      document: { getElementById: id => id === 'li-bundle-sources' ? sources : null },
      listTitle: () => '', esc: String, av: String, T: String, signed: String,
      llShopFamSafe: id => 'shop-' + id,
      renderListPage() {}, saveSettings() {}, listDraftDropdown() {}, listAutoSave() {},
      catMigrate() {}, listVarsRender() {}, listImgPrev() {}, liApplyModeUI() {},
      listRefresh() {
        const override = listState.overrides.PH || {};
        const pictures = (override.images || '').trim() ? override.images.split('\n') : listState.catImgs;
        renders.push({ pictures: pictures.slice(), price: override.vars?.[0]?.price });
      },
    });
  const parts = [{ title: 'Game', img: 'game', price: 3469 }, { title: 'Accessory', img: 'ball', price: 2658 }];
  await handoff(parts, { cc: 'PH', shop_id: '100' }, 6127);
  assert.equal(lst.tab, 'composer');
  assert.equal(listState.apiFamByCc.PH, 'shop-100');
  assert.equal(listState.apiFamByCc.BR, '__skip__');
  assert.match(listState.descExtra, /1\. Game\n2\. Accessory/);
  assert.deepEqual(Array.from(renders.at(-1).pictures), [
    'data:image/jpeg;base64,AA==', 'https://cdn.example/game', 'https://cdn.example/ball',
  ]);
  assert.equal(renders.at(-1).price, 6127);
  assert.equal(listState.overrides.PH.vars[0].stock, 1);
  restore(draft());
  assert.equal(renders.at(-1).price, 6127);
  restore({ overrides: { PH: { images: ['https://cdn.example/first', 'https://cdn.example/second'] } } });
  assert.deepEqual(Array.from(renders.at(-1).pictures), ['https://cdn.example/first', 'https://cdn.example/second']);
  const source = { type: 'supplier', title: 'Supplier item', img: 'ball', cost: 1800, url: 'https://jp.mercari.com/item/m123' };
  await handoff([{ title: 'Game', img: 'game' }, source], { cc: 'PH', shop_id: '100' }, null);
  assert.equal(renders.at(-1).price, undefined);
  assert.equal(listState.overrides.PH.vars[0].stock, 1);
  assert.equal(listState.costJpy, 0);
  const saved = JSON.parse(JSON.stringify(draft()));
  assert.deepEqual(saved.bundleSources, [{ title: source.title, url: source.url, cost: source.cost }]);
  assert.doesNotMatch(saved.descExtra, /mercari/);
  restore({});
  assert.equal(sources.hidden, true);
  restore({ ...saved, bundleSources: [...saved.bundleSources, { title: 'Invalid supplier', url: 'https://jp.mercari.com.example.org/item/m123' }] });
  assert.equal(sources.hidden, false);
  assert.match(sources.innerHTML, /https:\/\/jp\.mercari\.com\/item\/m123/);
  assert.match(sources.innerHTML, /¥1800/);
  assert.doesNotMatch(sources.innerHTML, /Invalid supplier/);
});
