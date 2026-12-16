
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const portal = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const gas = fs.readFileSync(process.env.SLS_GAS_CANDIDATE || path.join(root, 'shopee-openapi-sync.gs'), 'utf8');
function section(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + 1);
  assert(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const acct = vm.runInNewContext(section(portal, '  const FIN_ADJ_SELECT =', '  function pfDepFrom(')
  + '\n({ finAdjustedReceipt, finShopeeReceipt, finCancelResult, finReturns, finSlsPayouts, finNormalSaleRatios, finOpportunityForOrder })', {
  ordStatusKey: s => String(s).toLowerCase(),
  jstDate: ms => new Date(ms + 9 * 3600000).toISOString().slice(0,10),
  RET_PAID: /^(ACCEPTED|CLOSED|COMPLETED|REFUND_PAID)$/i,
  stageGuess_: raw => raw === 'Unpaid Order' ? { stage: '発送前', guess: false }
    : raw === 'Failed Delivery' ? { stage: '日本を出た後', guess: true } : { stage: '', guess: false }
});
const backend = vm.runInNewContext(
  section(gas, 'var ESCROW_ADJ_KEYS_ =', '/* 入金明細の fees')
  + section(gas, 'function slsProfitScanProof_', 'function slsProfitScanSync_')
  + '\n({ escrowAdj_, slsProfitScanProof_ })'
);

test('an explicit zero and negative adjusted receipt replace the old escrow amount', () => {
  assert.equal(acct.finShopeeReceipt({ amount: 120, finance_adjusted: '0' }), 0);
  assert.equal(acct.finShopeeReceipt({ amount: 120, finance_adjusted: '-28.50' }), -28.5);
  assert.equal(acct.finShopeeReceipt({ amount: -28.5, finance_adjusted: '110.03' }), 110.03);
  assert.equal(acct.finShopeeReceipt({ amount: 120, finance_adjusted: null }), 120);
  assert.equal(acct.finShopeeReceipt({ amount: 120, finance_adjusted: '' }), 120);
  assert.equal(backend.escrowAdj_({ escrow_amount_after_adjustment: 0 }).escrow_amount_after_adjustment, 0);
  assert(!Object.hasOwn(backend.escrowAdj_({}), 'escrow_amount_after_adjustment'));
});

test('a scanned cancellation uses the official net receipt once; a recovered item has no lost cost', () => {
  const order = { cancel_reason: 'Failed Delivery' };
  const scan = { stage: 'スキャン後' };
  const base = { amount: -6, finance_adjusted: '20', finance_adjustment: '26' };
  const net = acct.finCancelResult(order, null, scan, null, 1, 5000, base, 100);
  assert.equal(net.loss, 3000);
  assert.equal(net.pending, false);
  const fullLoss = acct.finCancelResult(order, null, scan, null, 1, 5000, { finance_adjusted: '0' }, 100);
  assert.equal(fullLoss.loss, 5000);
  assert.equal(fullLoss.pending, false);
  const recovered = acct.finCancelResult(order, null, scan, { kind: 'back' }, 1, 5000, { finance_adjusted: '0' }, 100);
  assert.equal(recovered.loss, 0);
  const before = acct.finCancelResult({ cancel_reason: 'Unpaid Order' }, null, null, null, 1, 5000, null, 100);
  assert.equal(before.loss, 0);
  assert.equal(before.pending, false);
  const unverified = acct.finCancelResult(order, null, null, null, 1, 5000, null, 100);
  assert.equal(unverified.loss, 0);
  assert.equal(unverified.pending, true);
  const awaiting = acct.finCancelResult(order, null, scan, null, 1, 5000, { amount: 20 }, 100);
  assert.equal(awaiting.loss, 5000);
  assert.equal(awaiting.pending, true);
});

test('a recognized payout stays outside profit until cancellation cost or delivery is confirmed', () => {
  const order = { cancel_reason: 'Failed Delivery' };
  const scan = { stage: 'スキャン後' };
  const payout = { amount: 0, finance_adjusted: '270307', finance_adjustment: '270307' };
  const rate = 0.006;
  const receipt = 270307 * rate;

  const incomplete = acct.finCancelResult(order, null, scan, null, 0, null, payout, rate);
  assert.equal(incomplete.loss, 0);
  assert.equal(incomplete.pendingReceipt, receipt);
  assert.equal(incomplete.pending, true);
  assert.equal(incomplete.counted, false);

  const unknownStage = acct.finCancelResult(order, null, null, null, 1, 600, payout, rate);
  assert.equal(unknownStage.loss, 0);
  assert.equal(unknownStage.pendingReceipt, receipt);
  assert.equal(unknownStage.pending, true);

  const confirmed = acct.finCancelResult(order, null, scan, null, 1, 600, payout, rate);
  assert.equal(confirmed.loss, 600 - receipt);
  assert.equal(confirmed.pendingReceipt, 0);
  assert.equal(confirmed.pending, false);
  const zeroCost = acct.finCancelResult(order, null, scan, null, 1, 0, payout, rate);
  assert.equal(zeroCost.loss, -receipt);
  assert.equal(zeroCost.pendingReceipt, 0);

  const recovered = acct.finCancelResult(order, null, scan, { kind: 'back' }, 0, null, payout, rate);
  assert.equal(recovered.loss, -receipt);
  assert.equal(recovered.pendingReceipt, 0);
  const debit = acct.finCancelResult(order, null, scan, null, 0, null,
    { amount: 0, finance_adjusted: '-20000', finance_adjustment: '-20000' }, rate);
  assert.equal(debit.loss, 120);
  assert.equal(debit.pendingReceipt, 0);
  assert.equal(debit.counted, true);
  assert.equal(debit.pending, true);
});

test('canceled orders carrying estimated positive sale proceeds contribute no revenue', () => {
  const estimates = [
    {amount: 111.53, finance_adjusted: '111.53', finance_adjustment: null},
    {amount: 111.53, finance_adjusted: '111.53', finance_adjustment: '0'},
    {amount: 120, finance_adjusted: '125', finance_adjustment: '5'}
  ];
  for (const income of estimates) {
    const before = acct.finCancelResult({cancel_reason: 'Unpaid Order'}, null, null, null, 0, null, income, 122);
    assert.equal(Math.abs(before.loss), 0);
    const after = acct.finCancelResult({cancel_reason: 'Failed Delivery'}, null, {stage: 'スキャン後'}, null, 1, 5000, income, 122);
    assert.equal(after.loss, 5000);
    assert.equal(after.pending, true);
  }
  const settlement = acct.finCancelResult({cancel_reason: 'Failed Delivery'}, null, {stage: 'スキャン後'}, null, 1, 5000,
    {amount: -206, finance_adjusted: '2340', finance_adjustment: '2546'}, 2.45);
  assert.equal(Math.round(settlement.loss), -733);
});

test('dispatch before scanning keeps the purchase cost in stock', () => {
  const order = {cancel_reason: 'Unpaid Order'};
  const expected = {amount: 120, finance_adjusted: '120'};
  const shipped = acct.finCancelResult(order, {stage: '日本国内'}, null, null, 1, 5000, expected, 122, '2026-12-15T00:00:00Z');
  assert.equal(Math.abs(shipped.loss), 0);
  assert.equal(shipped.pending, false);
  assert.equal(shipped.stage, '日本国内');
  const unresolved = acct.finCancelResult(order, null, null, null, 1, 5000, expected, 122, '2026-12-15T00:00:00Z');
  assert.equal(Math.abs(unresolved.loss), 0);
  assert.equal(unresolved.pending, true);
  assert.equal(unresolved.stage, '');
});

test('buyer refunds are tracked independently and repeat records do not multiply the order', () => {
  const rows = [
    {cc:'BR',order_sn:'1',refund_amount:100,status:'ACCEPTED'},
    {cc:'BR',order_sn:'1',refund_amount:100,status:'COMPLETED'},
    {cc:'BR',order_sn:'2',refund_amount:300,status:'CANCELLED'}
  ];
  const refunds = acct.finReturns(rows);
  assert.equal(refunds.size,1);
  assert.equal(refunds.get('BR:1'),100);
});

test('SLS+ payouts exclude unrelated credits and deduplicate repeated statements', () => {
  const common = {cc:'PH',order_sn:'261115AAA',amount:650,payout_time:1796043200,kind:'compensation'};
  const paid = {...common,module:'JPCB SLS+ payment',scenario:'JPCB SLS+ payment'};
  const duplicate = {...paid};
  const later = {...paid,amount:120,payout_time:1796129600};
  const freight = {...common,module:'Subsidy',scenario:'Refund Reverse shipping fee',amount:315};
  const older = {...common,order_sn:'260210AAA',module:'Non-Receipt',scenario:'Compensation for non-receipt parcel - Add:KRJP'};
  const result = acct.finSlsPayouts([paid,duplicate,later,freight,older]);
  assert.equal(result.get('PH:261115AAA').amount,770);
  assert.equal(result.get('PH:260210AAA').amount,650);
  assert.equal(result.get('PH:261115AAA').at,1796129600000);
});

test('lost profit includes positive-margin returns and does not add compensation twice', () => {
  const order = {cc:'PH',sn:'261115AAA',order_date:'2026-11-15',total:400};
  const income = {amount:300,amount_initial:300,amount_initial_at:'2026-11-16T00:00:00Z',
    finance_adjusted:'150',finance_adjustment:'-150',synced_at:'2026-12-05T00:00:00Z'};
  const payout = {amount:50,at:Date.parse('2026-12-04T00:00:00Z')};
  const date = Date.parse('2026-11-25T00:00:00Z');
  const ratios = new Map();
  const result = (inc, meta, purchaseCost) => acct.finOpportunityForOrder(order,inc,null,date,null,payout,null,meta,purchaseCost,2.5,ratios,false);
  assert.equal(result(income,null,250).amount,375);
  assert.equal(result(income,{kind:'back'},250).amount,125);
  assert.equal(result(income,{kind:'back'},null),null);
  assert.equal(result({...income,synced_at:'2026-12-01T00:00:00Z'},null,null),null);
  const noPayout = acct.finOpportunityForOrder(order,{...income,finance_adjusted:'0'},null,date,null,null,null,null,null,2.5,ratios,false);
  assert.equal(noPayout.amount,750);
});

test('historic order estimates use the ordinary country rate when no early receipt is available', () => {
  const orders = Array.from({length:10},(_,i)=>({cc:'MY',sn:'260115'+i,order_date:'2026-01-15',status:'Completed',total:100}));
  const income = Object.fromEntries(orders.map((o,i)=>['MY:'+o.sn,{amount:i===9?20:70}]));
  const ratios = acct.finNormalSaleRatios(orders,income,key=>key.endsWith('9'));
  assert.equal(ratios.get('2026-01:MY'),.7);
  const order = {cc:'MY',sn:'260205AAA',order_date:'2026-02-05',total:150};
  const received = {amount:25,amount_initial:36,amount_initial_at:'2026-05-01T00:00:00Z',finance_adjusted:'25'};
  const date=Date.parse('2026-03-01T00:00:00Z');
  const res=acct.finOpportunityForOrder(order,received,null,date,null,null,null,null,null,40,ratios,false);
  assert.equal(res.modeled,true);
  assert.equal(res.amount,3200);
  assert.equal(acct.finOpportunityForOrder(order,received,{deposit_init:65},date,null,null,null,null,null,40,ratios,false).amount,1600);
});

test('Shipper pickup statuses need warehouse or later logistics evidence', () => {
  const evidence = (status, description) => [{ logistics_status: status, description, update_time: 5 }];
  const stage = (status, description) => backend.slsProfitScanProof_(evidence(status, description)).stage;
  assert.equal(stage('ORDER_CREATED','Your order is being prepared for shipment.'),'');
  assert.equal(stage('ORDER_CREATED','Recebemos o seu pedido no nosso armazém e estamos preparando para envio.'),'');
  assert.equal(stage('PICKED_UP','Parcel was picked up from seller'), '');
  assert.equal(stage('PICKED_UP','[Japan] Parcel has arrived at  sorting centre'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[Japão] O pedido chegou ao centro de triagem'), 'スキャン後');
  assert.equal(stage('PICKED_UP','Parcel has arrived at the delivery hub : Mercedes Hub'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[Nhật Bản] Đơn hàng đã đến kho'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[Nhật Bản] Đơn hàng đã xuất kho quốc tế'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[ประเทศญี่ปุ่น] พัสดุถึงศูนย์คัดเเยกสินค้า: Japan'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[ประเทศญี่ปุ่น] พัสดุออกจากศูนย์คัดแยกสินค้า: Japan'), 'スキャン後');
  assert.equal(stage('PICKED_UP','[Nhật Bản] Người bán đang chuẩn bị hàng'), '');
  assert.equal(stage('PICKED_UP','Đơn hàng đã đến kho'), '');
  assert.equal(stage('CANCELED','[Nhật Bản] Đơn hàng đã đến kho'), '');
});

test('the follow-up sync keeps a later adjustment even when base escrow is unchanged', () => {
  const fn = section(gas, 'function recheckEscrowForReturns(', '// 手動用：注文同期');
  const writes = [];
  const run = vm.runInNewContext(fn + '\nrecheckEscrowForReturns', {
    bgAllowed_:()=>true, syncGate_:()=>true, escCursorGet_:()=>'', escCursorPut_:()=>{},
    Utilities:{formatDate:()=> '260601'}, now_:()=>100,
    listTokens_:()=>[{shop_id:1}],
    sbSelectAll_: table=>({
      returns:[{cc:'BR',order_sn:'260803AAAAABCD'}],
      app_kv:[],
      income:[{cc:'BR',sn:'260803AAAAABCD',amount:120,shop_id:1,adj:{escrow_amount_after_adjustment:0}}]
    })[table],
    callShop_:()=>({response:{order_income:{escrow_amount:120,escrow_amount_after_adjustment:45}}}),
    escrowBundle_:()=>null, escIncPart_:(_, value)=>value,
    escrowAdj_:backend.escrowAdj_, ESCROW_ADJ_KEYS_:['escrow_amount_after_adjustment'],
    escIncUpsert_:rows=>writes.push(...rows), Logger:{log:()=>{}}, ufPersist_:()=>{}
  });
  const result = run(2);
  assert.equal(result.moved,1);
  assert.equal(writes.length,1);
  assert.equal(writes[0].adj.escrow_amount_after_adjustment,45);
  assert.equal(writes[0].amount,120);
  assert(!Object.hasOwn(writes[0],'amount_at'));
});


test('missing tracking responses do not prevent later canceled orders from being checked', () => {
  const rows = [
    {cc:'PH',sn:'261201AAAAAAA',shop_id:1,tracking:'TN1',cancel_reason:'buyer cancel'},
    {cc:'PH',sn:'261201AAAAAAB',shop_id:1,tracking:null,cancel_reason:'Failed Delivery [system]'}
  ];
  const saved = new Map(), requested = [];
  const sandbox = {
    Utilities:{ formatDate: ()=>'2026-06-01' },
    sbSelectAll_: name => name === 'app_kv' ? [...saved.values()] : rows,
    sbUpsert_: (_, updated) => updated.forEach(r=>saved.set(r.k,r)),
    now_:()=>1000, bgAllowed_:()=>true, Logger:{log:()=>{}},
    callShop_: (_,__,q) => {
      requested.push(q.order_sn);
      return {response:{tracking_info:q.order_sn===rows[0].sn ? [] : [
        {logistics_status:'PICKED_UP',description:'[Japan] Parcel has arrived at sorting centre',update_time:4}
      ]}};
    }
  };
  const run = vm.runInNewContext(section(gas, 'function slsProfitScanProof_', 'function refreshIncomeAfterReturn_')
    + '\nslsProfitScanSync_', sandbox);
  assert.equal(run({1:{}},2000,1).verified,0);
  assert.equal(run({1:{}},2000,1).verified,1);
  assert.deepEqual(requested,rows.map(o=>o.sn));
  assert.equal(saved.get('sls_profit_scan_PH_261201AAAAAAB').v.stage,'スキャン後');
});

