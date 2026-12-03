const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const bundle = readFileSync(join(__dirname, '../main.js'), 'utf8');
const providers = ['anthropic', 'openai', 'gemini'];
const credentials = {
  anthropicApiKey: 'test-anthropic-key',
  openaiApiKey: 'test-openai-key',
  geminiApiKey: 'test-gemini-key',
};

function fixture(t, initial, native) {
  const dir = mkdtempSync(join(tmpdir(), 'weaklog-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'data.json');
  writeFileSync(path, JSON.stringify(initial));
  const deviceKeys = new Map();
  const state = { blockSave: false, legacySecret: null, failLegacyRead: false, failLegacyWrite: false };
  const read = () => JSON.parse(readFileSync(path, 'utf8'));

  class Plugin {
    app = {
      vault: {
        adapter: {
          secretStorage: {
            getSecret: async () => {
              if (state.failLegacyRead) throw new Error('Legacy read failed');
              return state.legacySecret;
            },
            setSecret: async (id, value) => {
              if (state.failLegacyWrite) throw new Error('Legacy write failed');
              state.legacySecret = value;
            },
          },
        },
      },
    };
    async loadData() { return read(); }
    async saveData(settings) {
      if (state.blockSave) throw new Error('Save failed');
      writeFileSync(path, JSON.stringify(settings));
    }
  }

  const load = requested => {
    if (requested === 'obsidian') return { Plugin, Modal: class {}, PluginSettingTab: class {} };
    if (requested === 'electron') return { safeStorage: native };
    if (requested === '@electron/remote') return {};
    return require(requested);
  };
  const module = { exports: {} };
  const environment = {};
  runInNewContext(bundle, {
    module,
    exports: module.exports,
    require: load,
    process: { ...process, platform: 'linux', env: environment },
    crypto: webcrypto,
    localStorage: {
      getItem: key => deviceKeys.get(key) ?? null,
      setItem: (key, value) => deviceKeys.set(key, value),
    },
    Buffer, URL, TextEncoder, TextDecoder, atob, btoa,
    fetch, Request, Response, Headers, FormData, Blob, File, ReadableStream, AbortController,
    setTimeout, clearTimeout, console,
  });

  const restart = async () => {
    const plugin = new module.exports.default();
    await plugin.loadSettings();
    return plugin;
  };
  return { read, restart, deviceKeys, environment, state };
}

function assertEncrypted(data) {
  assert.equal(data.enableEncryption, true);
  for (const field of ['apiKey', ...Object.keys(credentials)]) {
    assert.equal(Object.hasOwn(data, field), false, field);
  }
  for (const value of Object.values(credentials)) {
    assert.equal(JSON.stringify(data).includes(value), false);
  }
}

test('Web Crypto migrates all providers, survives reload, and supports updates, deletion and disabling', async t => {
  const app = fixture(t, { ...credentials, apiKey: 'legacy-duplicate' });
  const plugin = await app.restart();
  assert.equal(plugin.settings.enableEncryption, false);
  await plugin.setApiKeyEncryption(true);
  const data = app.read();
  assertEncrypted(data);
  assert.equal(JSON.stringify(data).includes('legacy-duplicate'), false);
  assert.equal(app.deviceKeys.size, 1);
  const [deviceKey] = app.deviceKeys.values();
  assert.equal(JSON.stringify(data).includes(deviceKey), false);

  const reloaded = await app.restart();
  for (const [index, provider] of providers.entries()) {
    assert.equal(await reloaded.getApiKey(provider), Object.values(credentials)[index]);
    assert.equal((await reloaded.getStoredApiKey(provider)).method, 'aes-gcm');
  }
  reloaded.settings.llmProvider = 'openai';
  assert.equal((await reloaded.getLLMClient()).provider.apiKey, credentials.openaiApiKey);
  app.environment.WEAKLOG_API_KEY = 'env-only';
  assert.equal((await reloaded.getLLMClient()).provider.apiKey, 'env-only');
  assert.equal(await reloaded.getApiKey('gemini'), 'env-only');
  await reloaded.saveApiKey('openai', credentials.openaiApiKey);
  assert.notEqual(app.read().encryptedApiKeys.openai.iv, data.encryptedApiKeys.openai.iv);
  await reloaded.saveApiKey('gemini', 'changed-gemini-key');
  await reloaded.saveApiKey('anthropic', '');
  assertEncrypted(app.read());
  assert.equal(JSON.stringify(app.read()).includes('changed-gemini-key'), false);
  assert.equal(JSON.stringify(app.read()).includes('env-only'), false);

  delete app.environment.WEAKLOG_API_KEY;
  assert.equal(await reloaded.getApiKey('anthropic'), null);
  await reloaded.setApiKeyEncryption(false);
  assert.equal(app.read().enableEncryption, false);
  assert.equal(app.read().encryptedApiKeys, undefined);
  assert.equal(app.read().geminiApiKey, 'changed-gemini-key');
  assert.equal(app.read().openaiApiKey, credentials.openaiApiKey);
});

test('legacy Anthropic sources remain readable and migrate without reviving deleted keys', async t => {
  const app = fixture(t, {});
  app.state.legacySecret = 'legacy-secret';
  const plugin = await app.restart();
  app.state.failLegacyRead = true;
  await assert.rejects(plugin.setApiKeyEncryption(true), /Legacy read failed/);
  assert.deepEqual(app.read(), {});
  app.state.failLegacyRead = false;
  assert.equal((await plugin.getStoredApiKey('anthropic')).method, 'secret');
  await plugin.setApiKeyEncryption(true);
  assertEncrypted(app.read());
  assert.equal(JSON.stringify(app.read()).includes('legacy-secret'), false);
  assert.equal(await plugin.getApiKey('anthropic'), 'legacy-secret');
  await plugin.saveApiKey('anthropic', '');
  await plugin.setApiKeyEncryption(false);
  assert.equal(await (await app.restart()).getApiKey('anthropic'), null);

  const legacy = fixture(t, { apiKey: 'legacy-data' });
  const oldPlugin = await legacy.restart();
  await oldPlugin.setApiKeyEncryption(true);
  assertEncrypted(legacy.read());
  assert.equal(await (await legacy.restart()).getApiKey('anthropic'), 'legacy-data');
});

test('updates an active legacy Anthropic key in the same store without saving plaintext', async t => {
  const app = fixture(t, {});
  app.state.legacySecret = 'legacy-secret';
  const plugin = await app.restart();
  assert.equal((await plugin.getStoredApiKey('anthropic')).method, 'secret');

  await plugin.saveApiKey('anthropic', 'replacement');
  assert.equal(app.state.legacySecret, 'replacement');
  assert.deepEqual(app.read(), {});
  const reloaded = await app.restart();
  assert.equal((await reloaded.getStoredApiKey('anthropic')).method, 'secret');
  assert.equal(await reloaded.getApiKey('anthropic'), 'replacement');

  app.state.failLegacyWrite = true;
  await assert.rejects(reloaded.saveApiKey('anthropic', 'failed-replacement'), /Legacy write failed/);
  assert.equal(await reloaded.getApiKey('anthropic'), 'replacement');
  assert.deepEqual(app.read(), {});

  app.state.failLegacyWrite = false;
  await reloaded.saveApiKey('anthropic', '');
  assert.equal(await (await app.restart()).getApiKey('anthropic'), null);
  await reloaded.saveApiKey('anthropic', 'after-clearing');
  assert.equal(app.state.legacySecret, 'after-clearing');
  assert.deepEqual(app.read(), {});
});

test('stores a new Anthropic key in data.json when encryption is off', async t => {
  const app = fixture(t, {});
  const plugin = await app.restart();
  await plugin.saveApiKey('anthropic', 'new-key');
  assert.equal(app.read().anthropicApiKey, 'new-key');
  assert.equal(app.state.legacySecret, null);
  assert.equal((await (await app.restart()).getStoredApiKey('anthropic')).method, 'data');
});

test('failed migration or missing device key keeps the previous stored settings', async t => {
  const app = fixture(t, credentials);
  const plugin = await app.restart();
  app.state.blockSave = true;
  await assert.rejects(plugin.setApiKeyEncryption(true), /Save failed/);
  assert.deepEqual(app.read(), credentials);
  assert.equal(plugin.settings.enableEncryption, false);

  app.state.blockSave = false;
  await plugin.setApiKeyEncryption(true);
  const encrypted = app.read();
  app.deviceKeys.clear();
  const reloaded = await app.restart();
  await assert.rejects(reloaded.getApiKey('openai'), /device encryption key is unavailable/);
  await assert.rejects(reloaded.setApiKeyEncryption(false), /device encryption key is unavailable/);
  assert.deepEqual(app.read(), encrypted);
  assert.equal(app.deviceKeys.size, 0);
});

test('uses a mocked native backend and skips Linux basic_text', async t => {
  let backend = 'gnome_libsecret';
  const app = fixture(t, credentials, {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: value => Buffer.from([...value].reverse().join('')),
    decryptString: value => [...value.toString()].reverse().join(''),
  });
  const plugin = await app.restart();
  await plugin.setApiKeyEncryption(true);
  assertEncrypted(app.read());
  assert.equal(app.deviceKeys.size, 0);
  assert.equal((await plugin.getStoredApiKey('openai')).method, 'safeStorage');
  assert.equal(await plugin.getApiKey('openai'), credentials.openaiApiKey);

  backend = 'basic_text';
  await assert.rejects(plugin.getApiKey('openai'), /OS key storage is unavailable/);
  await plugin.saveApiKey('gemini', 'replacement');
  assert.equal((await plugin.getStoredApiKey('gemini')).method, 'aes-gcm');
  assert.equal(app.read().encryptedApiKeys.openai.method, 'safeStorage');
});

test('queued migration, API-key edits and ordinary settings saves keep the latest data', async t => {
  const app = fixture(t, credentials);
  const plugin = await app.restart();
  const migration = plugin.setApiKeyEncryption(true);
  const edit = plugin.saveApiKey('openai', 'queued-openai-key');
  plugin.settings.defaultCooldownDays = 30;
  await Promise.all([migration, edit, plugin.saveSettings()]);
  assertEncrypted(app.read());
  assert.equal(JSON.stringify(app.read()).includes('queued-openai-key'), false);
  assert.equal(app.read().defaultCooldownDays, 30);
  assert.equal(await plugin.getApiKey('openai'), 'queued-openai-key');
});
