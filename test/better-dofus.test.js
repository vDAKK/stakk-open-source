'use strict';

const assert = require('assert');
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const createBetterDofus = require('../lib/better-dofus');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  ok  ${name}`);
  passed++;
}

function makeFakeDeps(overrides = {}) {
  let cfg = overrides.initialConfig || {};
  const routes = {};
  const listeners = {};
  const deps = {
    fs, path, os, crypto,
    https: { get: () => { throw new Error('unexpected network'); } },
    spawn: overrides.spawn || (() => {
      const ee = new EventEmitter();
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.kill = () => {};
      process.nextTick(() => ee.emit('close', 1));
      return ee;
    }),
    on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    registerRoute: (m, p, fn) => { routes[`${m} ${p}`] = fn; },
    log: () => {},
    loadConfig: () => cfg,
    saveConfig: (c) => { cfg = c; },
    runningPids: overrides.runningPids || {},
    runKey: (a, g) => `${a}:${g}`,
    APP_ROOT: overrides.APP_ROOT || os.tmpdir(),
    platform: overrides.platform || 'win32',
    resolveDofusExe: overrides.resolveDofusExe || (() => null),
    initialDelayMs: overrides.initialDelayMs ?? 0,
    retryIntervalMs: overrides.retryIntervalMs ?? 5,
  };
  const api = createBetterDofus(deps);
  return { api, routes, listeners, getCfg: () => cfg };
}

(async () => {
  console.log('better-dofus');

  await test('parseReleaseIni lit les hashes et métadonnées', () => {
    const { api } = makeFakeDeps();
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const h3 = 'c'.repeat(64);
    const m = api._parseReleaseIni([
      'format=1',
      'clientVersion=3.7.14.18',
      'revision=2017000',
      `gameHash=${h1.toUpperCase()}`,
      `metadataHash=${h2}`,
      `BetterDofus.dll=${h3}`,
      `BetterDofusLoader.exe=${h1}`,
    ].join('\n'));
    assert.strictEqual(m.clientVersion, '3.7.14.18');
    assert.strictEqual(m.revision, 2017000);
    assert.strictEqual(m.gameHash, h1);
    assert.strictEqual(m.metadataHash, h2);
    assert.strictEqual(m.files['BetterDofus.dll'], h3);
    assert.strictEqual(m.files['BetterDofusLoader.exe'], h1);
  });

  await test('parseSettingsIni détecte les options doublons', () => {
    const { api } = makeFakeDeps();
    const s = api._parseSettingsIni('# comment\ntreasureButton=1\nresourceMapEnabled=0\nresourceMiniMapEnabled=1\nautoLoad=1\n');
    assert.strictEqual(s.treasureButton, true);
    assert.strictEqual(s.resourceMapEnabled, false);
    assert.strictEqual(s.resourceMiniMapEnabled, true);
    assert.strictEqual(s.autoLoad, true);
  });

  await test('compareVersionsDesc trie numériquement (2.17.0 > 2.9.5 > 1.15.0)', () => {
    const { api } = makeFakeDeps();
    const sorted = ['BetterDofus-1.15.0', 'BetterDofus-2.9.5', 'BetterDofus-2.17.0'].sort(api._compareVersionsDesc);
    assert.deepStrictEqual(sorted, ['BetterDofus-2.17.0', 'BetterDofus-2.9.5', 'BetterDofus-1.15.0']);
  });

  await test('shouldInjectForAccount respecte enabled, scope all et par compte', () => {
    const { api } = makeFakeDeps();
    assert.strictEqual(api._shouldInjectForAccount({ enabled: false, scope: 'all', accounts: [] }, 42), false);
    assert.strictEqual(api._shouldInjectForAccount({ enabled: true, scope: 'all', accounts: [] }, 42), true);
    assert.strictEqual(api._shouldInjectForAccount({ enabled: true, scope: 'account', accounts: [10, 42] }, 42), true);
    assert.strictEqual(api._shouldInjectForAccount({ enabled: true, scope: 'account', accounts: [10] }, 42), false);
  });

  await test('verifyReleaseFiles valide les SHA-256 et rejette un binaire altéré', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stakk-bd-test-'));
    try {
      const relDir = path.join(tmp, 'BetterDofus-2.17.0');
      fs.mkdirSync(relDir, { recursive: true });
      const dll = Buffer.from('fake-dll');
      const exe = Buffer.from('fake-loader');
      fs.writeFileSync(path.join(relDir, 'BetterDofus.dll'), dll);
      fs.writeFileSync(path.join(relDir, 'BetterDofusLoader.exe'), exe);
      fs.writeFileSync(path.join(relDir, 'release.ini'), [
        'format=1',
        'clientVersion=3.7.14.18',
        `gameHash=${'1'.repeat(64)}`,
        `metadataHash=${'2'.repeat(64)}`,
        `BetterDofus.dll=${sha256(dll)}`,
        `BetterDofusLoader.exe=${sha256(exe)}`,
      ].join('\n'));

      const { api } = makeFakeDeps({ APP_ROOT: tmp });
      const list = api._listReleasesInDir(tmp);
      assert.strictEqual(list.length, 1);
      assert.strictEqual(api._verifyReleaseFiles(list[0]), true);

      // Altération de la DLL → rejet immédiat
      fs.writeFileSync(path.join(relDir, 'BetterDofus.dll'), Buffer.from('tampered'));
      assert.strictEqual(api._verifyReleaseFiles(list[0]), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('hors Windows : supported=false et aucun hook launch posé', async () => {
    const { routes, listeners } = makeFakeDeps({ platform: 'darwin' });
    const st = await routes['GET /api/better-dofus']();
    assert.strictEqual(st.supported, false);
    assert.strictEqual((listeners.launch || []).length, 0);
  });

  await test('POST /api/better-dofus persiste la config et détecte doublons + compatibilité', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stakk-bd-e2e-'));
    try {
      const gameDir = path.join(tmp, 'game');
      const metaDir = path.join(gameDir, 'Dofus_Data', 'il2cpp_data', 'Metadata');
      fs.mkdirSync(metaDir, { recursive: true });
      const dofusExe = path.join(gameDir, 'Dofus.exe');
      const gameAsm = Buffer.from('game-assembly-bytes');
      const metaDat = Buffer.from('metadata-bytes');
      fs.writeFileSync(dofusExe, 'exe');
      fs.writeFileSync(path.join(gameDir, 'GameAssembly.dll'), gameAsm);
      fs.writeFileSync(path.join(metaDir, 'global-metadata.dat'), metaDat);

      const bdBase = path.join(tmp, 'BetterDofus');
      const relDir = path.join(bdBase, 'BetterDofus-2.17.0');
      fs.mkdirSync(relDir, { recursive: true });
      const dll = Buffer.from('dll-ok');
      const loader = Buffer.from('loader-ok');
      fs.writeFileSync(path.join(relDir, 'BetterDofus.dll'), dll);
      fs.writeFileSync(path.join(relDir, 'BetterDofusLoader.exe'), loader);
      fs.writeFileSync(path.join(relDir, 'release.ini'), [
        'format=1',
        'clientVersion=3.7.14.18',
        `gameHash=${sha256(gameAsm)}`,
        `metadataHash=${sha256(metaDat)}`,
        `BetterDofus.dll=${sha256(dll)}`,
        `BetterDofusLoader.exe=${sha256(loader)}`,
      ].join('\n'));
      fs.writeFileSync(path.join(bdBase, 'BetterDofus-settings.ini'), 'treasureButton=1\nresourceMapEnabled=1\n');

      const { routes, getCfg } = makeFakeDeps({
        APP_ROOT: tmp,
        resolveDofusExe: () => dofusExe,
      });

      const res = await routes['POST /api/better-dofus']({
        enabled: true,
        scope: 'account',
        accounts: [101],
        dir: bdBase,
      });
      assert.strictEqual(res.supported, true);
      assert.strictEqual(res.config.enabled, true);
      assert.deepStrictEqual(res.config.accounts, [101]);
      assert.strictEqual(res.detected.found, true);
      assert.strictEqual(res.detected.compatible, true);
      assert.strictEqual(res.detected.version, '2.17.0');
      assert.strictEqual(res.duplicates.treasure, true);
      assert.strictEqual(res.duplicates.resources, true);
      assert.strictEqual(getCfg().betterDofus.enabled, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await test('injectPid réessaie sur Cannot enumerate target modules puis Game runtime is not loaded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stakk-bd-retry-'));
    try {
      const gameDir = path.join(tmp, 'game');
      const metaDir = path.join(gameDir, 'Dofus_Data', 'il2cpp_data', 'Metadata');
      fs.mkdirSync(metaDir, { recursive: true });
      const dofusExe = path.join(gameDir, 'Dofus.exe');
      const gameAsm = Buffer.from('asm');
      const metaDat = Buffer.from('meta');
      fs.writeFileSync(dofusExe, 'exe');
      fs.writeFileSync(path.join(gameDir, 'GameAssembly.dll'), gameAsm);
      fs.writeFileSync(path.join(metaDir, 'global-metadata.dat'), metaDat);

      const relDir = path.join(tmp, 'BetterDofus-2.17.0');
      fs.mkdirSync(relDir, { recursive: true });
      const dll = Buffer.from('dll-ok');
      const loader = Buffer.from('loader-ok');
      fs.writeFileSync(path.join(relDir, 'BetterDofus.dll'), dll);
      fs.writeFileSync(path.join(relDir, 'BetterDofusLoader.exe'), loader);
      fs.writeFileSync(path.join(relDir, 'release.ini'), [
        'format=1',
        'clientVersion=3.7.14.18',
        `gameHash=${sha256(gameAsm)}`,
        `metadataHash=${sha256(metaDat)}`,
        `BetterDofus.dll=${sha256(dll)}`,
        `BetterDofusLoader.exe=${sha256(loader)}`,
      ].join('\n'));

      let calls = 0;
      const { routes } = makeFakeDeps({
        APP_ROOT: tmp,
        initialConfig: { betterDofus: { enabled: true, scope: 'all', dir: relDir } },
        runningPids: { '777:dofus3': process.pid },
        resolveDofusExe: () => dofusExe,
        spawn: (exe) => {
          const ee = new EventEmitter();
          ee.stdout = new EventEmitter();
          ee.stderr = new EventEmitter();
          ee.kill = () => {};
          process.nextTick(() => {
            if (exe === 'tasklist') {
              ee.emit('close', 0);
              return;
            }
            calls++;
            if (calls === 1) {
              ee.stderr.emit('data', Buffer.from('Cannot enumerate target modules\n'));
              ee.emit('close', 1);
            } else if (calls === 2) {
              ee.stderr.emit('data', Buffer.from('Game runtime is not loaded\n'));
              ee.emit('close', 1);
            } else {
              ee.stdout.emit('data', Buffer.from('DLL chargee par Windows.\nEtat : READY\n'));
              ee.emit('close', 0);
            }
          });
          return ee;
        },
      });

      const res = await routes['POST /api/better-dofus/inject']({ accountId: 777 });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(calls, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed}/${passed} tests OK`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
