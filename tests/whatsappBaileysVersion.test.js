import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolveBaileysWaVersion } from '../services/whatsappBot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('WhatsApp Baileys Version Resolution (Fix 405 Connection Failure)', () => {
  const silentLogger = {
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  test('menggunakan fetchLatestWaWebVersion jika valid dan mengembalikan source wa-web', async () => {
    const mockWaWeb = async () => ({ version: [2, 3000, 1056643362], isLatest: true });
    const mockFallback = async () => {
      throw new Error('Fallback tidak boleh dipanggil jika WA Web berhasil');
    };

    const result = await resolveBaileysWaVersion({
      fetchWaWeb: mockWaWeb,
      fetchFallback: mockFallback,
      log: silentLogger
    });

    expect(result.version).toEqual([2, 3000, 1056643362]);
    expect(result.isLatest).toBe(true);
    expect(result.source).toBe('wa-web');
  });

  test('melakukan fallback ke fetchLatestBaileysVersion jika fetchLatestWaWebVersion mengembalikan error', async () => {
    const mockWaWeb = async () => ({ version: [2, 3000, 1043857760], isLatest: false, error: new Error('HTTP 503') });
    const mockFallback = async () => ({ version: [2, 3000, 1043857760], isLatest: true });

    const result = await resolveBaileysWaVersion({
      fetchWaWeb: mockWaWeb,
      fetchFallback: mockFallback,
      log: silentLogger
    });

    expect(result.version).toEqual([2, 3000, 1043857760]);
    expect(result.source).toBe('baileys-default');
  });

  test('melakukan fallback ke fetchLatestBaileysVersion jika fetchLatestWaWebVersion melempar exception', async () => {
    const mockWaWeb = async () => {
      throw new Error('Request timeout');
    };
    const mockFallback = async () => ({ version: [2, 3000, 1043857760], isLatest: true });

    const result = await resolveBaileysWaVersion({
      fetchWaWeb: mockWaWeb,
      fetchFallback: mockFallback,
      log: silentLogger
    });

    expect(result.version).toEqual([2, 3000, 1043857760]);
    expect(result.source).toBe('baileys-default');
  });

  test('services/whatsappBot.mjs memanggil resolveBaileysWaVersion() di startWhatsAppBot()', () => {
    const botFile = fs.readFileSync(path.join(__dirname, '../services/whatsappBot.mjs'), 'utf8');
    expect(botFile).toContain('fetchLatestWaWebVersion');
    expect(botFile).toContain('await resolveBaileysWaVersion()');
  });
});
