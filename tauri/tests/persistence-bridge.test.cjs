const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const bridge = fs.readFileSync(path.join(__dirname, '../src-tauri/src/bridge.js'), 'utf8');
const marker = 'koc-atomic-last-operation';

function setup(invoke = async () => {}, bootData = {}, {engine = 'sqlite', saleAppend = false} = {}) {
  const calls = [], timers = new Map(), warning = [];
  let now = 0, timerId = 0, reloads = 0;
  const window = {
    __KOC_BOOT__: { data: bootData, engine, saleAppend },
    __TAURI_INTERNALS__: {
      invoke(command, args) {
        calls.push({ command, args });
        return invoke(command, args);
      }
    },
    addEventListener() {}
  };
  vm.runInNewContext(bridge, { window, location: { reload() { reloads++; } }, console: { error() {} },
    document: {
      createElement() { return { style: {}, remove() {}, set textContent(text) { warning.push(text); } }; },
      body: { appendChild() {} }
    },
    setTimeout(fn, delay) { timers.set(++timerId, { fn, at: now + delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  function advance(ms) {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.fn();
    }
  }
  return { advance, calls, warning, window, reloads: () => reloads };
}

const settle = () => new Promise(setImmediate);
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const denied = { code:'permission_denied', message:'Yönetici yetkisi gerekli veya kayıt geçersiz.' };
const dailyBackup = { 'koc-backups':'[{"reason":"Günlük otomatik yedek"}]', 'koc-last-auto-backup-date':'2026-11-27' };

test('ordinary writes precede one acknowledged transaction for stock, receipt and credit', async () => {
  const oldWrite = deferred(), diskWrite = deferred();
  let writes = 0;
  const s = setup(() => (++writes === 1 ? oldWrite.promise : diskWrite.promise), { 'koc-prods': '10' });
  s.window.kocStore.write('koc-settings', 'new setting');
  const sale = s.window.kocStore.commit('sale-id', {
    'koc-prods': '9', 'koc-sales': '["sale-id"]', 'koc-cari-state': '{"saleId":"sale-id"}'
  });
  assert.equal(s.calls.length, 1);
  assert.equal(s.window.kocStore.read('koc-prods'), '10');
  assert.throws(() => s.window.kocStore.write('koc-prods', '3'), /Toplu kayıt/);
  assert.equal(s.window.kocStore.commit('sale-id', { 'koc-prods': '8' }), sale);

  oldWrite.resolve();
  await settle();
  assert.equal(s.calls.length, 2);
  const ops = JSON.parse(JSON.stringify(s.calls[1].args.ops));
  assert.deepEqual(ops.map(op => op.key), ['koc-prods', 'koc-sales', 'koc-cari-state', marker]);
  assert.equal(ops[3].val, 'sale-id');
  assert.equal(s.window.kocStore.read('koc-sales'), null);

  diskWrite.resolve();
  assert.equal((await sale).alreadyCommitted, false);
  assert.equal(s.window.kocStore.read('koc-prods'), '9');
  assert.equal(s.window.kocStore.read('koc-sales'), '["sale-id"]');
  assert.equal(s.window.kocStore.read('koc-cari-state'), '{"saleId":"sale-id"}');
  assert.equal((await s.window.kocStore.commit('sale-id', { 'koc-prods': '8' })).alreadyCommitted, true);
  assert.equal(s.calls.length, 2);
});

test('reopening reads the last transaction marker and prevents repeating it', async () => {
  const s = setup(async () => assert.fail('no duplicate disk write'), { 'koc-prods': '9', [marker]: 'sale-id' });
  assert.equal((await s.window.kocStore.commit('sale-id', { 'koc-prods': '8' })).alreadyCommitted, true);
  assert.equal(s.window.kocStore.read('koc-prods'), '9');
  assert.throws(() => s.window.kocStore.remove(marker), /İşlem kimliği/);
});

test('permanent denial rolls back the whole ordinary group without blocking later writes or close', async () => {
  const earlier = deferred();
  let writes = 0;
  const s = setup(async command => {
    if (command !== 'kv_apply') return;
    if (++writes === 1) return earlier.promise;
    if (writes === 2) throw denied;
  }, { 'koc-held': 'old cart', 'koc-held-shadow': 'old copy' });
  const store = s.window.kocStore;
  store.write('koc-last-auto-backup-date','2026-11-20');
  store.remove('koc-held');
  store.write('koc-held-shadow','pending copy');
  store.write('koc-backups','pending backup');
  assert.equal(store.read('koc-held'), null);
  assert.equal(store.read('koc-held-shadow'),'pending copy');

  earlier.resolve();
  assert.equal(await s.window.kocApp.flush(),true);
  assert.equal(store.read('koc-held'),'old cart');
  assert.equal(store.read('koc-held-shadow'),'old copy');
  assert.equal(store.read('koc-backups'),null);
  assert.equal(store.read('koc-last-auto-backup-date'),'2026-11-20');
  assert.equal(s.window.kocApp.pendingWrites(),0);
  assert.match(s.warning.join('\n'),/KAYIT REDDEDİLDİ.*\nYönetici/);

  assert.equal((await store.commit('new-sale',{'koc-sales':'["new-sale"]'})).alreadyCommitted,false);
  assert.equal(await s.window.__kocFlushAndClose(2),true);
  assert.deepEqual(s.calls.map(call=>call.command),['kv_apply','kv_apply','kv_apply','flush_done']);
});

test('rollback keeps a newer optimistic write and eventually rolls back to that acknowledged value', async () => {
  const rejected = deferred(), newest = deferred();
  let writes = 0;
  const s = setup(async command => {
    if (command !== 'kv_apply') return;
    if (++writes === 1) return rejected.promise;
    if (writes === 2) return newest.promise;
    throw denied;
  }, {'koc-held':'old cart'});
  const store = s.window.kocStore;
  store.write('koc-held','denied cart');
  store.write('koc-held','new cart');
  rejected.reject(denied);
  await settle();
  assert.equal(store.read('koc-held'),'new cart');
  assert.equal(s.calls.length,2);
  assert.equal(s.calls.at(-1).args.ops[0].val,'new cart');
  newest.resolve();
  assert.equal(await s.window.kocApp.flush(),true);
  store.remove('koc-held');
  assert.equal(store.read('koc-held'),null);
  assert.equal(await s.window.kocApp.flush(),true);
  assert.equal(store.read('koc-held'),'new cart');
});

test('transient ordinary disk failure still retries the latest write', async () => {
  let writes = 0;
  const s = setup(async command => {
    if (command === 'kv_apply' && ++writes === 1) throw new Error('disk busy');
  }, {'koc-held':'old cart'});
  const store = s.window.kocStore;
  store.write('koc-held','first cart');
  await settle();
  store.write('koc-held','new cart');
  const close = s.window.__kocFlushAndClose(1);
  s.advance(499);
  assert.deepEqual(s.calls.map(call=>call.command),['kv_apply']);
  s.advance(1);
  assert.equal(await close,true);
  assert.equal(store.read('koc-held'),'new cart');
  const writesToDisk = s.calls.filter(call=>call.command === 'kv_apply');
  assert.equal(writesToDisk.length,2);
  assert.equal(writesToDisk[1].args.ops[0].val,'new cart');
});

test('a denied atomic transaction leaves the committed data and closing available', async () => {
  const s = setup(async command => {
    if (command === 'kv_apply') throw denied;
  }, { 'koc-business-settings':'old' });
  const store = s.window.kocStore;
  await assert.rejects(store.commit('denied-change',{'koc-business-settings':'new'}),
    {code:'permission_denied', message:denied.message});
  assert.equal(store.read('koc-business-settings'),'old');
  assert.equal(store.read(marker),null);
  assert.equal(await s.window.__kocFlushAndClose(3),true);
  assert.match(s.warning.join('\n'),/KAYIT REDDEDİLDİ/);
  assert.deepEqual(s.calls.map(call=>call.command),['kv_apply','flush_done']);
});

test('failed native transaction keeps old data and blocks transitions until a successful retry', async () => {
  let writes = 0;
  const s = setup(async command => { if (command === 'kv_apply' && ++writes === 1) throw new Error('disk busy'); },
    { 'koc-prods': '10', 'koc-old': 'keep' });
  const changes = { 'koc-prods': '9', 'koc-old': null };
  await assert.rejects(s.window.kocStore.commit('sale-id', changes), /disk busy/);
  assert.equal(s.window.kocStore.read('koc-prods'), '10');
  assert.equal(s.window.kocStore.read('koc-old'), 'keep');
  assert.equal(s.window.kocStore.read(marker), null);
  assert.equal(await s.window.__kocReload(), false);
  assert.equal(await s.window.__kocFlushAndClose(1), false);
  assert.equal(s.reloads(), 0);
  assert.deepEqual(s.calls.map(call => call.command), ['kv_apply', 'flush_blocked']);
  assert.equal(s.calls.at(-1).args.generation, 1);
  assert.equal(s.calls.at(-1).args.reason, 'write_failed');
  assert.match(s.warning.join('\n'), /diske yazılamadı/);

  assert.equal((await s.window.kocStore.commit('sale-id', changes)).alreadyCommitted, false);
  assert.equal(s.window.kocStore.read('koc-prods'), '9');
  assert.equal(s.window.kocStore.read('koc-old'), null);
  assert.equal(await s.window.__kocFlushAndClose(2), true);
  assert.equal(s.calls.at(-1).command, 'flush_done');
  assert.equal(s.calls.at(-1).args.generation, 2);
});

test('close waits for daily backup disk acknowledgement and can proceed if the backup fails', async () => {
  const disk = deferred();
  const s = setup(command => command === 'kv_apply' ? disk.promise : Promise.resolve());
  const store = s.window.kocStore;
  const backup = store.commit('backup-id', dailyBackup);
  const close = s.window.__kocFlushAndClose(1);
  await settle();
  assert.deepEqual(s.calls.map(call => call.command), ['kv_apply']);

  disk.reject('disk busy');
  await assert.rejects(backup, /disk busy/);
  assert.equal(await close, true);
  assert.equal(store.read('koc-backups'), null);
  assert.equal(store.read('koc-last-auto-backup-date'), null);
  assert.match(s.warning.join('\n'), /Günlük yedek diske yazılamadı/);
  assert.deepEqual(s.calls.map(call => call.command), ['kv_apply', 'flush_done']);
});

test('successful daily backup does not clear an independent sale failure', async () => {
  let writes = 0;
  const s = setup(async command => { if (command === 'kv_apply' && ++writes === 1) throw 'disk busy'; });
  const store = s.window.kocStore;
  const sale = {'koc-sales':'["sale-id"]'};
  await assert.rejects(store.commit('sale-id', sale), /disk busy/);
  await store.commit('backup-id', dailyBackup);
  assert.equal(store.read('koc-last-auto-backup-date'), '2026-11-27');
  assert.equal(store.read('koc-sales'), null);
  assert.equal(await s.window.__kocFlushAndClose(1), false);
  assert.equal(s.calls.at(-1).args.reason, 'write_failed');

  await store.commit('sale-id', sale);
  assert.equal(await s.window.__kocFlushAndClose(2), true);
  assert.equal(store.read('koc-sales'), '["sale-id"]');
});

test('daily backup queues ordinary writes before FIFO commits and close waits for all acknowledgements', async () => {
  const writes = [deferred(), deferred(), deferred(), deferred()];
  let nextWrite = 0;
  const s = setup(command => command === 'kv_apply' ? writes[nextWrite++].promise : Promise.resolve());
  const store = s.window.kocStore;
  const backup = store.commit('backup-id', dailyBackup);
  const first = store.commit('first-sale', { 'koc-sales': '["first-sale"]' });
  const second = store.commit('second-sale', { 'koc-sales': '["second-sale","first-sale"]' });
  assert.equal(store.commit('second-sale', { 'koc-sales': '[]' }), second);
  assert.equal(store.write('koc-last-auto-backup-date', '2026-11-28'), true);
  const close = s.window.__kocFlushAndClose(5);
  assert.equal(s.window.kocApp.pendingWrites(), 4);
  assert.equal(nextWrite, 1);
  assert.equal(store.read('koc-sales'), null);

  writes[0].resolve();
  await backup;
  assert.equal(s.calls[1].args.ops[0].key, 'koc-last-auto-backup-date');
  assert.equal(store.read('koc-last-auto-backup-date'), '2026-11-28');
  writes[1].resolve();
  await settle();
  assert.equal(s.calls[2].args.ops.at(-1).val, 'first-sale');
  assert.equal(store.read('koc-sales'), null);
  writes[2].resolve();
  await first;
  assert.equal(s.calls[3].args.ops.at(-1).val, 'second-sale');
  assert.equal(store.read('koc-sales'), '["first-sale"]');
  assert.equal(s.calls.length, 4);
  writes[3].resolve();
  await second;
  assert.equal(await close, true);
  assert.equal(s.calls.at(-1).command, 'flush_done');
  assert.equal(store.read('koc-sales'), '["second-sale","first-sale"]');
});

test('sale queued during backup stays pending across close timeout and continues after backup rejection', async () => {
  const backupDisk = deferred();
  const saleDisk = deferred();
  const s = setup(async command => {
    if (command === 'kv_apply') return backupDisk.promise;
    if (command === 'sale_append') return saleDisk.promise;
  }, {}, {saleAppend:true});
  const store = s.window.kocStore;
  const backup = store.commit('backup-id', dailyBackup);
  const sale = store.commitSale('sale-id', { id:'sale-id' }, { 'koc-prods':'[]' });
  const close = s.window.__kocFlushAndClose(5);
  s.advance(7000);
  assert.equal(await close, false);
  assert.deepEqual(s.calls.map(call => call.command), ['kv_apply', 'flush_blocked']);
  assert.equal(s.window.kocApp.pendingWrites(), 2);

  backupDisk.reject('disk busy');
  await assert.rejects(backup, /disk busy/);
  assert.equal(s.calls[2].command, 'sale_append');
  assert.equal(store.read('koc-last-auto-backup-date'), null);
  saleDisk.resolve({ alreadyCommitted:false });
  await sale;
  assert.equal(await s.window.__kocFlushAndClose(6), true);
  assert.equal(store.read('koc-sales'), '[{"id":"sale-id"}]');
  assert.equal(s.calls.at(-1).command, 'flush_done');
});

test('a queued transaction success cannot hide a preceding disk failure', async () => {
  const failedDisk = deferred();
  let writes = 0;
  const s = setup(async command => { if (command === 'kv_apply' && ++writes === 1) return failedDisk.promise; });
  const store = s.window.kocStore;
  const held = { 'koc-held':'["parked"]' };
  const first = store.commit('park-cart', held);
  const second = store.commit('other-change', { 'koc-settings':'[]' });
  failedDisk.reject('disk busy');
  await assert.rejects(first, /disk busy/);
  await second;
  assert.equal(await s.window.__kocFlushAndClose(1), false);
  assert.equal(s.calls.at(-1).args.reason, 'write_failed');
  assert.equal(store.read('koc-held'), null);
  await store.commit('park-cart', held);
  assert.equal(await s.window.__kocFlushAndClose(2), true);
});

test('SQLite sends individual receipts and preserves the legacy sales view until a replacement', async () => {
  const s = setup(async () => ({alreadyCommitted:false}), { 'koc-sales':'[{"id":17,"total":60.0}]' }, {saleAppend:true});
  const store = s.window.kocStore;
  const receipt = { id:'first', total:18 };
  const first = store.commitSale('first', receipt, { 'koc-prods':'["first"]' });
  receipt.total = 45;
  const second = store.commitSale('second', {id:'second', total:11}, { 'koc-prods':'["second"]' });
  await Promise.all([first, second]);
  assert.deepEqual(s.calls.map(call => call.command), ['sale_append', 'sale_append']);
  const firstCall = JSON.parse(JSON.stringify(s.calls[0].args));
  assert.deepEqual(firstCall.sale, {id:'first', total:18});
  assert.deepEqual(firstCall.ops.map(op => op.key), ['koc-prods', marker]);
  const canonical = '[{"id":"second","total":11},{"id":"first","total":18},{"id":17,"total":60.0}]';
  assert.equal(store.read('koc-sales'), canonical);
  assert.equal(s.window.kocDB.getAll()['koc-sales'], canonical);
  assert.equal((await store.commitSale('first', {id:'first'}, { 'koc-prods':'[]' })).alreadyCommitted, true);
  assert.equal(s.calls.length, 2);
  await store.commit('restore', { 'koc-sales':'[{"id":"replacement"}]' });
  assert.equal(store.read('koc-sales'), '[{"id":"replacement"}]');
  assert.equal(setup().window.kocStore.commitSale, undefined);
  assert.equal(setup(undefined, {}, {engine:'json', saleAppend:true}).window.kocStore.commitSale, undefined);
});

test('a native replay uses authoritative related values and adds a receipt only if missing', async () => {
  const s = setup(async () => ({ alreadyCommitted:true, values:{ 'koc-prods':'["saved"]', [marker]:'later' } }),
    { 'koc-sales':'[{"id":"recorded"}]' }, {saleAppend:true});
  const store = s.window.kocStore;
  for (const id of ['recorded', 'previous-ack-lost']) {
    assert.equal((await store.commitSale(id, {id}, { 'koc-prods':'["old"]' })).alreadyCommitted, true);
  }
  assert.equal(store.read('koc-sales'), '[{"id":"previous-ack-lost"},{"id":"recorded"}]');
  assert.equal(store.read('koc-prods'), '["saved"]');
  assert.equal(store.read(marker), 'later');
});

test('reload and close timeouts with a delayed write never tell native code the data is ready', async () => {
  const diskWrite = deferred();
  const s = setup(command => command === 'kv_apply' ? diskWrite.promise : Promise.resolve());
  s.window.kocStore.write('koc-sales', '["sale-id"]');
  const reload = s.window.__kocReload();
  s.advance(7000);
  assert.equal(await reload, false);
  assert.equal(s.reloads(), 0);
  const close = s.window.__kocFlushAndClose(11);
  s.advance(7000);
  assert.equal(await close, false);
  assert.deepEqual(s.calls.map(x => x.command), ['kv_apply', 'flush_blocked']);
  assert.equal(s.calls.at(-1).args.generation, 11);
  assert.equal(s.calls.at(-1).args.reason, 'pending');
  assert.equal(s.window.kocApp.pendingWrites(), 1);

  diskWrite.resolve();
  assert.equal(await s.window.__kocReload(), true);
  assert.equal(s.reloads(), 1);
  assert.equal(await s.window.__kocFlushAndClose(12), true);
  assert.deepEqual(s.calls.map(x => x.command), ['kv_apply', 'flush_blocked', 'flush_done']);
  assert.equal(s.calls.at(-1).args.generation, 12);
});

test('closing waits for an in-flight sale and prevents other writes before the acknowledgement', async () => {
  const diskWrite = deferred();
  const s = setup(command => command === 'kv_apply' ? diskWrite.promise : Promise.resolve());
  const sale = s.window.kocStore.commit('sale-id', { 'koc-sales': '["sale-id"]' });
  const close = s.window.__kocFlushAndClose(4);
  await settle();
  assert.deepEqual(s.calls.map(x => x.command), ['kv_apply']);
  assert.throws(() => s.window.kocStore.write('koc-sales', '[]'), /kapanış/);
  diskWrite.resolve();
  await sale;
  assert.equal(await close, true);
  assert.deepEqual(s.calls.map(x => x.command), ['kv_apply', 'flush_done']);
  assert.equal(s.calls.at(-1).args.generation, 4);
  assert.throws(() => s.window.kocStore.write('koc-sales', '[]'), /kapanış/);
});

test('a busy or obsolete native close acknowledgement leaves the next retry available', async () => {
  const s = setup(async (command, args) => {
    if (command === 'flush_done') return args.generation === 2;
  });
  assert.equal(await s.window.__kocFlushAndClose(1), false);
  assert.equal(s.window.kocStore.write('koc-sales', '[]'), true);
  assert.equal(await s.window.__kocFlushAndClose(2), true);
  assert.deepEqual(s.calls.map(x => x.command), ['flush_done', 'kv_apply', 'flush_done']);
});

test('a failed native shutdown after acknowledgement lets the cashier save and retry', async () => {
  const s = setup();
  assert.equal(await s.window.__kocFlushAndClose(1), true);
  assert.throws(() => s.window.kocStore.write('koc-test', 'value'), /kapanış/);
  s.window.__kocCloseFailed();
  assert.equal(s.window.kocStore.write('koc-test', 'value'), true);
  assert.equal(await s.window.__kocFlushAndClose(2), true);
  assert.deepEqual(s.calls.map(call => call.command), ['flush_done', 'kv_apply', 'flush_done']);
});

test('kocApp.close requests native flush-and-exit command', async () => {
  const s = setup(async command => command === 'app_close');
  assert.equal(await s.window.kocApp.close(), true);
  assert.deepEqual(s.calls.map(call => call.command), ['app_close']);
});
