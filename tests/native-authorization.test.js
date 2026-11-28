const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {assertAuthorized,createSession,pinKey,startupMigrations} = require('../native-authorization');
const cari = require('../cari-core');

const catalog = [{ b:'83000001', n:'Örnek', c:'İçecek', p:12.8, k:20, s:10, stockTracked:true }];
const customer = cari.addCustomer(cari.createState(), {name:'Örnek müşteri',createdAt:100});
const receipt = {
  id:'synthetic-sale', at:100, d:'26.11.2026 15:00', paymentMethod:'cari',
  customerId:customer.customers[0].id, customerName:'Örnek müşteri',
  items:[{b:'83000001',n:'Örnek',p:12.8,q:1,k:20,totalCents:1280}],
  total:12.8, paid:0, change:0
};
const encoded = records => Object.entries(records).map(([key,value]) => [key,JSON.stringify(value)]);

function syntheticSale() {
  const memory = Object.fromEntries(encoded({'koc-prods':catalog,'koc-sales':[], 'koc-cari-state':customer}));
  const next = cari.addCreditSale(customer, {
    customerId:receipt.customerId,saleId:receipt.id,at:receipt.at,items:receipt.items,description:'Veresiye satış'
  });
  const records = encoded({'koc-prods':[{...catalog[0],s:9}],'koc-sales':[receipt],'koc-cari-state':next});
  return {memory,next,records};
}

test('native cashier can append a receipt, its stock movement and the matching cari record', () => {
  const {memory,records} = syntheticSale();
  assert.doesNotThrow(() => assertAuthorized(memory, records, false));
  assert.throws(() => assertAuthorized(memory, encoded({'koc-prods':[{...catalog[0],p:54}]}), false), /Yönetici yetkisi/);
  assert.throws(() => assertAuthorized(memory, encoded({'koc-operational-settings':{trackStock:false}}), false), /Yönetici yetkisi/);
  assert.doesNotThrow(() => assertAuthorized(memory, encoded({'koc-prods':[{...catalog[0],p:54}]}), true));
});

test('native cashier can add a customer and collect a payment against the persisted lots', () => {
  const {memory,next} = syntheticSale();
  const another = cari.addCustomer(customer,{name:'Yeni cari',createdAt:101});
  assert.doesNotThrow(() => assertAuthorized(memory, encoded({'koc-cari-state':another}), false));
  memory['koc-cari-state'] = JSON.stringify(next);
  const payment = cari.recordPayment(next,{customerId:receipt.customerId,amount:2,at:102});
  assert.doesNotThrow(() => assertAuthorized(memory, encoded({'koc-cari-state':payment}), false));
});

test('cashier can retain a consistent before or after backup in a transaction that holds a cart and adds a customer', () => {
  const previous = {products:catalog,sales:[],heldSales:[],cariState:customer};
  const after = {
    ...previous,
    heldSales:[{id:101,cart:receipt.items}],
    cariState:cari.addCustomer(customer,{name:'Yeni örnek müşteri',createdAt:102})
  };
  const memory = Object.fromEntries(encoded({
    'koc-prods':previous.products,'koc-sales':previous.sales,
    'koc-held':previous.heldSales,'koc-cari-state':previous.cariState,'koc-backups':[previous]
  }));
  const group = snapshot => encoded({
    'koc-held':after.heldSales,'koc-cari-state':after.cariState,'koc-backups':[snapshot,previous]
  });

  assert.doesNotThrow(() => assertAuthorized(memory, group(after), false));
  assert.doesNotThrow(() => assertAuthorized(memory, group(previous), false));
  assert.throws(() => assertAuthorized(memory, group({...after,cariState:previous.cariState}), false), /Yönetici yetkisi/);
  assert.throws(() => assertAuthorized(memory, [...group(after),...encoded({
    'koc-prods':[{...catalog[0],p:54}]
  })], false), /Yönetici yetkisi/);
});

test('a cashier backup cannot introduce cari records absent from the persisted or proposed snapshot', () => {
  const {lastId,...legacyEmpty} = cari.createState();
  const snapshot = {products:catalog,sales:[],heldSales:[]};
  const memory = Object.fromEntries(encoded({'koc-prods':catalog,'koc-sales':[],'koc-held':[]}));
  const backupOnly = state => encoded({'koc-backups':[{...snapshot,cariState:state}]});

  for (const empty of [undefined,null,legacyEmpty,{...legacyEmpty,lastId}]) {
    assert.doesNotThrow(() => assertAuthorized(memory, backupOnly(empty), false));
  }
  assert.throws(() => assertAuthorized(memory, backupOnly(customer), false), /Yönetici yetkisi/);

  const after = {...snapshot,cariState:customer,heldSales:[{id:101,cart:receipt.items}]};
  const group = candidate => encoded({
    'koc-held':after.heldSales,'koc-cari-state':after.cariState,'koc-backups':[candidate]
  });
  assert.doesNotThrow(() => assertAuthorized(memory, group(after), false));
  assert.throws(() => assertAuthorized(memory, group({...snapshot,cariState:customer}), false), /Yönetici yetkisi/);
});

test('native PIN sessions migrate plaintext only on success, enforce cooldown and expire', () => {
  let time = 10;
  const auth = createSession(() => time);
  const memory = {'koc-admin-pin':'0642','koc-admin-pin-shadow':'0642'};
  const apply = changes => changes.forEach(([key,value]) => {
    if (value === null) delete memory[key];
    else memory[key] = value;
  });
  for (let i=0;i<3;i++) assert.equal(auth.unlock(memory,'1234',apply).ok,false);
  assert.equal(auth.unlock(memory,'0642',apply).retryMs,5000);
  assert.equal(memory['koc-admin-pin'],'0642');
  time += 5000;
  assert.equal(auth.unlock(memory,'0642',apply).remainingMs,300000);
  assert.match(memory['koc-admin-pin'],/^pbkdf2:[a-f\d]{32}:[a-f\d]{64}$/);
  assert.equal(memory['koc-admin-pin-shadow'],undefined);
  assert.equal(pinKey('koc-admin-pin-emergency'),true);
  time += 300000;
  assert.equal(auth.authenticated(),false);
  assert.equal(auth.changePin(memory,'0642','7592',apply).ok,true);
  assert.equal(auth.authenticated(),false);
  assert.equal(auth.unlock(memory,'7592',apply).ok,true);
  assert.equal(auth.lock().remainingMs,0);
});

test('native startup normalizes existing data once and recovers stored values without a renderer write', () => {
  const html = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  const original = {b:' 83000001 ',n:'Örnek',p:23,s:7,c:'Tütün',k:20};
  const disk = Object.fromEntries(encoded({'koc-prods':[original],'koc-sales-shadow':[receipt],'koc-held':[]}));
  const ops = startupMigrations(disk,html,200);
  for (const [key,value] of ops) disk[key] = value;
  const [product] = JSON.parse(disk['koc-prods']);
  assert.equal(product.b,'83000001');
  assert.equal(product.k,0);
  assert.equal(product.p,23);
  assert.equal(product.s,7);
  assert.equal(JSON.parse(disk['koc-backups'])[0].products[0].k,20);
  assert.equal(JSON.parse(disk['koc-sales'])[0].id,receipt.id);
  assert.deepEqual(startupMigrations(disk,html,400),[]);
  assert.ok(JSON.parse(Object.fromEntries(startupMigrations({},html,50))['koc-prods']).length > 200);
});

test('fractional measured quantities, stock delta, cari lots and authorized cart discounts validate cleanly', () => {
  const cable = [{ b:'2001000000015', n:'Bakır Kablo', c:'Hırdavat', u:'Metre', p:200, k:20, s:10, stockTracked:true }];
  const cust = cari.addCustomer(cari.createState(), { id:'c-nalbur', name:'Yılmaz Elektrik', createdAt:100 });
  const memory = Object.fromEntries(encoded({
    'koc-prods': cable,
    'koc-sales': [],
    'koc-cari-state': cust,
    'koc-operational-settings': { trackStock:true, allowNegativeStock:false, allowCashierDiscount:false }
  }));

  const measuredSale = {
    id:'m-1', at:200, d:'28.11.2026 10:00', paymentMethod:'cash', customerId:null,
    items:[{ b:'2001000000015', n:'Bakır Kablo', p:200, q:0.35, k:20, totalCents:7000 }],
    total:70, paid:100, change:30
  };
  assert.doesNotThrow(() => assertAuthorized(memory, encoded({
    'koc-prods': [{ ...cable[0], s:9.65 }],
    'koc-sales': [measuredSale]
  }), false));

  const discountedSale = { ...measuredSale, id:'m-2', discountCents:500, total:65, paid:65, change:0 };
  const discOps = encoded({ 'koc-prods': [{ ...cable[0], s:9.65 }], 'koc-sales': [discountedSale] });
  assert.throws(() => assertAuthorized(memory, discOps, false), /Yönetici yetkisi/);
  assert.doesNotThrow(() => assertAuthorized(memory, discOps, true));

  const allowMemory = {
    ...memory,
    'koc-operational-settings': JSON.stringify({ trackStock:true, allowNegativeStock:false, allowCashierDiscount:true })
  };
  assert.doesNotThrow(() => assertAuthorized(allowMemory, discOps, false));

  const cariMeasured = {
    id:'m-3', at:300, d:'28.11.2026 10:05', paymentMethod:'cari', customerId:'c-nalbur',
    items:[{ b:'2001000000015', n:'Bakır Kablo', p:200, q:3.5, k:20, totalCents:70000 }],
    total:700, paid:0, change:0
  };
  const nextCari = cari.addCreditSale(cust, {
    customerId:'c-nalbur', saleId:'m-3', at:300, items:cariMeasured.items, description:'Veresiye satış'
  });
  assert.doesNotThrow(() => assertAuthorized(memory, encoded({
    'koc-prods': [{ ...cable[0], s:6.5 }],
    'koc-sales': [cariMeasured],
    'koc-cari-state': nextCari
  }), false));
});

test('cashier sale succeeds when catalog holds legacy string or noisy float stock values', () => {
  const catalog = [
    { b:'86912488', n:'UZUN PARLAMENT', p:115, c:'Sigara', k:0, s:'' },
    { b:'LEGACY-STR', n:'Eski String Stoklu', p:25, c:'Atıştırmalık', k:10, s:'15' },
    { b:'LEGACY-COMMA', n:'Ondalık String', p:100, u:'Kilogram', k:20, s:'2,5', stockTracked:true },
    { b:'LEGACY-ZERO', n:'Eski Sıfır String', p:15, c:'Atıştırmalık', k:10, s:'0' },
    { b:'LEGACY-TEXT', n:'Bozuk Stok Metni', p:10, c:'Atıştırmalık', k:10, s:'abc' },
    { b:'LEGACY-NOISE', n:'Float Gürültülü', p:10, c:'Atıştırmalık', k:10, s:1.3333333 },
    { b:869000123, n:'Sayısal Barkod', p:20, c:'Atıştırmalık', k:10, s:0 }
  ];
  const mem = {
    'koc-prods': JSON.stringify(catalog),
    'koc-sales': '[]'
  };
  const parlSale = {
    id:'leg-cash-1', at:1000, d:'28.11.2026', paymentMethod:'cash', customerId:null,
    items:[{ b:'86912488', n:'UZUN PARLAMENT', p:115, q:1, k:0, totalCents:11500 }],
    total:115, paid:115, change:0
  };
  assert.doesNotThrow(() => assertAuthorized(mem, encoded({
    'koc-prods': catalog,
    'koc-sales': [parlSale]
  }), false));

  const mixedSale = {
    id:'leg-cash-2', at:1010, d:'28.11.2026', paymentMethod:'cash', customerId:null,
    items:[
      { b:'LEGACY-STR', n:'Eski String Stoklu', p:25, q:2, k:10, totalCents:5000 },
      { b:'LEGACY-COMMA', n:'Ondalık String', p:100, q:0.4, k:20, totalCents:4000 },
      { b:'LEGACY-ZERO', n:'Eski Sıfır String', p:15, q:1, k:10, totalCents:1500 }
    ],
    total:105, paid:105, change:0
  };
  const updated = catalog.map(p => {
    if (p.b === 'LEGACY-STR') return { ...p, s:13, stockTracked:true };
    if (p.b === 'LEGACY-COMMA') return { ...p, s:2.1, stockTracked:true };
    return p;
  });
  assert.doesNotThrow(() => assertAuthorized(mem, encoded({
    'koc-prods': updated,
    'koc-sales': [mixedSale]
  }), false));
});
