import type { LLMProviderType, WeaklogSettings } from '../types';

export type KeyProvider = Exclude<LLMProviderType, 'ollama'>;
export type EncryptedKey =
  | { method: 'safeStorage'; value: string }
  | { method: 'aes-gcm'; value: string; iv: string };

const fields = {
  anthropic: 'anthropicApiKey',
  openai: 'openaiApiKey',
  gemini: 'geminiApiKey',
} as const;

export const keyProviders = Object.keys(fields) as KeyProvider[];

interface SafeStorage {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  isAsyncEncryptionAvailable?(): Promise<boolean>;
  encryptStringAsync?(value: string): Promise<Buffer>;
  decryptStringAsync?(value: Buffer): Promise<{ result: string; isTemporarilyUnavailable?: boolean }>;
}

function findSafeStorage(): SafeStorage | undefined {
  const desktop = globalThis as typeof globalThis & { require?: NodeRequire };
  const load = (name: string) => {
    try {
      return desktop.require?.(name);
    } catch {
      return undefined;
    }
  };
  return load('electron')?.safeStorage ?? load('@electron/remote')?.safeStorage;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

const keyId = 'weaklog-processor-aes-gcm-v1';

interface LegacySecret {
  value: string;
  save(value: string): Promise<void>;
}

export class ApiKeyStorage {
  constructor(private readonly findLegacySecret: () => Promise<LegacySecret | null>) {}

  private async nativeStorage() {
    try {
      const storage = findSafeStorage();
      if (!storage) return undefined;
      const linux = typeof process !== 'undefined' && process.platform === 'linux';
      const backend = storage.getSelectedStorageBackend?.();
      if (linux && (!backend || backend === 'basic_text' || backend === 'unknown')) return undefined;
      if (storage.isEncryptionAvailable?.()) {
        return {
          encrypt: storage.encryptString.bind(storage),
          decrypt: storage.decryptString.bind(storage),
        };
      }
      if (await storage.isAsyncEncryptionAvailable?.() && storage.encryptStringAsync && storage.decryptStringAsync) {
        const encrypt = storage.encryptStringAsync.bind(storage);
        const decrypt = storage.decryptStringAsync.bind(storage);
        return {
          encrypt,
          decrypt: async (value: Buffer) => {
            const result = await decrypt(value);
            if (result.isTemporarilyUnavailable) throw new Error('OS key storage is temporarily unavailable.');
            return result.result;
          },
        };
      }
    } catch {
      // Use Web Crypto when the Electron bridge or OS backend is unavailable.
    }
    return undefined;
  }

  private async webKey(create: boolean): Promise<CryptoKey> {
    if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is unavailable.');
    let stored = globalThis.localStorage.getItem(keyId);
    if (stored == null && create) {
      const generated = toBase64(crypto.getRandomValues(new Uint8Array(32)));
      globalThis.localStorage.setItem(keyId, generated);
      stored = generated;
      if (globalThis.localStorage.getItem(keyId) !== stored) throw new Error('Could not store the device encryption key.');
    }
    if (typeof stored !== 'string') throw new Error('The device encryption key is unavailable.');
    return crypto.subtle.importKey('raw', fromBase64(stored), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  private async encrypt(value: string): Promise<EncryptedKey> {
    const native = await this.nativeStorage();
    if (native) return { method: 'safeStorage', value: (await native.encrypt(value)).toString('base64') };

    const key = await this.webKey(true);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value));
    return { method: 'aes-gcm', value: toBase64(new Uint8Array(cipher)), iv: toBase64(iv) };
  }

  private async decrypt(record: EncryptedKey): Promise<string> {
    if (record.method === 'safeStorage') {
      const native = await this.nativeStorage();
      if (!native) throw new Error('OS key storage is unavailable on this device.');
      return native.decrypt(Buffer.from(record.value, 'base64'));
    }
    if (record.method !== 'aes-gcm') throw new Error('Unknown API key encryption format.');
    const key = await this.webKey(false);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(record.iv) }, key, fromBase64(record.value),
    );
    return new TextDecoder().decode(plain);
  }

  async read(settings: WeaklogSettings, provider: KeyProvider) {
    if (settings.enableEncryption) {
      const record = settings.encryptedApiKeys?.[provider];
      return record ? { value: await this.decrypt(record), method: record.method } : null;
    }

    const value = settings[fields[provider]] || (provider === 'anthropic' ? settings.apiKey : '');
    if (value) return { value, method: 'data' } as const;
    if (provider === 'anthropic' && !settings.ignoreLegacyAnthropicSecret) {
      const legacy = await this.findLegacySecret();
      if (legacy?.value) return { value: legacy.value, method: 'secret' } as const;
    }
    return null;
  }

  private async encode(encrypted: boolean, value: string): Promise<string | EncryptedKey | undefined> {
    if (!value) return undefined;
    if (!encrypted) return value;
    const record = await this.encrypt(value);
    if (await this.decrypt(record) !== value) throw new Error('Could not verify the encrypted API key.');
    return record;
  }

  private update(settings: Partial<WeaklogSettings>, provider: KeyProvider, value: string | EncryptedKey | undefined) {
    settings[fields[provider]] = typeof value === 'string' ? value : undefined;
    if (provider === 'anthropic') {
      settings.apiKey = undefined;
      settings.ignoreLegacyAnthropicSecret = true;
    }
    const encrypted = { ...settings.encryptedApiKeys };
    delete encrypted[provider];
    if (value && typeof value !== 'string') encrypted[provider] = value;
    settings.encryptedApiKeys = Object.keys(encrypted).length ? encrypted : undefined;
  }

  async changeKey(settings: WeaklogSettings, provider: KeyProvider, value: string): Promise<Partial<WeaklogSettings> | undefined> {
    if (provider === 'anthropic' && !settings.enableEncryption && !settings.ignoreLegacyAnthropicSecret &&
        !settings.anthropicApiKey && !settings.apiKey) {
      const legacy = await this.findLegacySecret();
      if (legacy) {
        await legacy.save(value);
        return;
      }
    }
    const next: Partial<WeaklogSettings> = { encryptedApiKeys: settings.encryptedApiKeys };
    this.update(next, provider, await this.encode(settings.enableEncryption, value));
    return next;
  }

  async changeMode(settings: WeaklogSettings, encrypted: boolean): Promise<Partial<WeaklogSettings>> {
    const next: Partial<WeaklogSettings> = { enableEncryption: encrypted, encryptedApiKeys: undefined };
    for (const provider of keyProviders) {
      const key = await this.read(settings, provider);
      this.update(next, provider, await this.encode(encrypted, key?.value ?? ''));
    }
    return next;
  }
}

export function settingsForDisk(settings: WeaklogSettings): WeaklogSettings {
  const data = { ...settings };
  if (data.enableEncryption) {
    delete data.apiKey;
    for (const provider of keyProviders) delete data[fields[provider]];
  }
  return data;
}
