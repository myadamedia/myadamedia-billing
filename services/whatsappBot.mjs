import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';

const require = createRequire(import.meta.url);
const { logger } = require('../config/logger.js');
const { getSetting, getNowLocal, formatDateLocal, getCurrentDateInTimezone } = require('../config/settingsManager.js');
const customerDevice = require('./customerDeviceService.js');
const { WaLidStore } = require('./waLidStore.js');
const billingSvc = require('./billingService.js');
const mikrotikSvc = require('./mikrotikService.js');
const customerSvc = require('./customerService.js');
const agentSvc = require('./agentService.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');

// Rate Limiting untuk WhatsApp Bot Self-Service
const rateLimitStore = new Map(); // Format: { phone: { count: 0, lastReset: timestamp } }
const MAX_COMMANDS_PER_MINUTE = 10;
const COMMAND_COOLDOWN_MS = 2000; // 2 detik cooldown antar perintah
const commandCooldownStore = new Map(); // Format: { phone: lastCommandTimestamp }

function checkRateLimit(phone) {
  const now = Date.now();
  const userLimit = rateLimitStore.get(phone);

  if (!userLimit) {
    rateLimitStore.set(phone, { count: 1, lastReset: now });
    return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - 1 };
  }

  // Reset counter setiap menit
  if (now - userLimit.lastReset >= 60000) {
    rateLimitStore.set(phone, { count: 1, lastReset: now });
    return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - 1 };
  }

  // Cek limit
  if (userLimit.count >= MAX_COMMANDS_PER_MINUTE) {
    const resetTime = userLimit.lastReset + 60000;
    const waitTime = Math.ceil((resetTime - now) / 1000);
    return { allowed: false, waitTime };
  }

  // Increment counter
  userLimit.count++;
  return { allowed: true, remaining: MAX_COMMANDS_PER_MINUTE - userLimit.count };
}

function checkCommandCooldown(phone) {
  const now = Date.now();
  const lastCommand = commandCooldownStore.get(phone);

  if (!lastCommand) {
    commandCooldownStore.set(phone, now);
    return { allowed: true };
  }

  const elapsed = now - lastCommand;
  if (elapsed < COMMAND_COOLDOWN_MS) {
    const waitTime = Math.ceil((COMMAND_COOLDOWN_MS - elapsed) / 1000);
    return { allowed: false, waitTime };
  }

  commandCooldownStore.set(phone, now);
  return { allowed: true };
}

function getPhoneFromKey(key) {
  if (!key) return null;
  if (typeof key === 'string') {
    const [rawUser] = key.split('@');
    const user = (rawUser || '').split(':')[0].split('.')[0];
    const phone = user.replace(/\D/g, '');
    if (!phone) return null;
    return phone.startsWith('0') ? '62' + phone.slice(1) : phone;
  }
  const candidate = key.senderPn || key.remoteJid || key.participant;
  if (!candidate || typeof candidate !== 'string') return null;
  const [rawUser] = candidate.split('@');
  const user = (rawUser || '').split(':')[0].split('.')[0];
  const phone = user.replace(/\D/g, '');
  if (!phone) return null;
  return phone.startsWith('0') ? '62' + phone.slice(1) : phone;
}

function waBrand() {
  const companyHeader = getSetting('company_header', 'Billing System');
  const footerInfo = getSetting('footer_info', 'Internet Tanpa Batas');
  const sep = '─'.repeat(30);
  return { companyHeader, footerInfo, sep };
}

function waWrap(title, body) {
  const { companyHeader, footerInfo, sep } = waBrand();
  const t = String(title || '').trim();
  const b = String(body || '').trim();
  const head = t ? `${t}\n${sep}\n🏢 *${companyHeader}*\n${sep}\n` : `🏢 *${companyHeader}*\n${sep}\n`;
  const foot = footerInfo ? `\n${sep}\n${footerInfo}` : '';
  return head + b + foot;
}

function waAutoWrap(text) {
  const { sep } = waBrand();
  const t = String(text || '').trim();
  if (!t) return t;
  if (t.includes(sep)) return t;
  return waWrap('', t);
}

function getMessageText(m) {
  const msg = m.message;
  if (!msg) return '';
  if (msg.conversation) return msg.conversation;
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;
  return '';
}

/** Field tambahan Baileys 6.7: senderPn = JID nomor, senderLid = JID @lid */
function normalizeKey(key) {
  if (!key) return {};
  return {
    remoteJid: key.remoteJid,
    senderPn: key.senderPn || null,
    senderLid: key.senderLid || null
  };
}

async function resolveCustomerTag(key, lidStore) {
  const { remoteJid, senderPn, senderLid } = normalizeKey(key);
  if (!remoteJid || remoteJid.endsWith('@g.us')) return null;

  const tryPnAndCache = async (pnJid, lidJid) => {
    const digits = customerDevice.phoneFromPnJid(pnJid);
    if (!digits) return null;

    // 1. Coba cari di Billing Database dulu
    const customer = customerSvc.findCustomerByAny(digits);
    if (customer && (customer.genieacs_tag || customer.pppoe_username)) {
      const tag = customer.genieacs_tag || customer.pppoe_username || digits;
      if (lidJid) lidStore.set(lidJid, tag);
      lidStore.set(pnJid, tag);
      return tag;
    }

    // 2. Fallback: Cari langsung di GenieACS (berdasarkan tag yang mirip nomor)
    const found = await customerDevice.findDeviceWithTagVariants(digits);
    if (!found) return null;
    if (lidJid) lidStore.set(lidJid, found.canonicalTag);
    lidStore.set(pnJid, found.canonicalTag);
    return found.canonicalTag;
  };

  if (remoteJid.endsWith('@s.whatsapp.net')) {
    const found = await tryPnAndCache(remoteJid, senderLid && senderLid.endsWith('@lid') ? senderLid : null);
    if (found) return found;
    return lidStore.get(remoteJid);
  }

  if (remoteJid.endsWith('@lid')) {
    const cached = lidStore.get(remoteJid);
    if (cached) return cached;
    if (senderPn && senderPn.endsWith('@s.whatsapp.net')) {
      return tryPnAndCache(senderPn, remoteJid);
    }
    return null;
  }

  return null;
}

async function resolveCustomerContext(key, lidStore) {
  const { remoteJid, senderPn, senderLid } = normalizeKey(key);
  if (!remoteJid || remoteJid.endsWith('@g.us')) return null;

  const pnDigits = senderPn && senderPn.endsWith('@s.whatsapp.net') ? customerDevice.phoneFromPnJid(senderPn) : null;
  const remoteDigits = remoteJid.endsWith('@s.whatsapp.net') ? customerDevice.phoneFromPnJid(remoteJid) : null;
  const digits = pnDigits || remoteDigits || null;

  const cached =
    (remoteJid.endsWith('@lid') ? lidStore.get(remoteJid) : null) ||
    (senderLid && senderLid.endsWith('@lid') ? lidStore.get(senderLid) : null) ||
    (senderPn && senderPn.endsWith('@s.whatsapp.net') ? lidStore.get(senderPn) : null) ||
    (remoteJid.endsWith('@s.whatsapp.net') ? lidStore.get(remoteJid) : null) ||
    null;

  let customer = null;
  if (digits) customer = customerSvc.findCustomerByAny(digits);
  if (!customer && cached) customer = customerSvc.findCustomerByAny(cached);

  let billingKey = digits || null;
  if (!billingKey && customer && customer.phone) billingKey = String(customer.phone);
  if (!billingKey && cached && /^\d+$/.test(String(cached))) billingKey = String(cached);

  let deviceKey =
    (customer && (customer.genieacs_tag || customer.pppoe_username) ? (customer.genieacs_tag || customer.pppoe_username) : null) ||
    cached ||
    digits ||
    null;

  if (!deviceKey) return null;

  if (digits) {
    const tagToCache = (customer && (customer.genieacs_tag || customer.pppoe_username)) ? (customer.genieacs_tag || customer.pppoe_username) : deviceKey;
    const pnJid = senderPn && senderPn.endsWith('@s.whatsapp.net') ? senderPn : (remoteJid.endsWith('@s.whatsapp.net') ? remoteJid : null);
    const lidJid = remoteJid.endsWith('@lid') ? remoteJid : (senderLid && senderLid.endsWith('@lid') ? senderLid : null);
    if (pnJid) lidStore.set(pnJid, tagToCache);
    if (lidJid) lidStore.set(lidJid, tagToCache);
  }

  return { billingKey: billingKey || deviceKey, deviceKey };
}

function formatInfo(data) {
  if (!data) return waWrap('📡 *STATUS ONU*', '❌ Data perangkat tidak ditemukan di GenieACS.');

  const lines = [
    `🟢 *Status:* ${data.status}`,
    `📶 *SSID:* ${data.ssid}`,
    `⏱️ *Last Inform:* ${data.lastInform}`,
    `📡 *RX Power:* ${data.rxPower}`,
    `🌐 *PPPoE IP:* ${data.pppoeIP}`,
    `👤 *PPPoE User:* ${data.pppoeUsername}`,
    `⏳ *Uptime:* ${data.uptime}`,
    `⏳ *PPPoE Uptime:* ${data.pppoeUptime || '-'}`,
    `📱 *User WiFi (2.4G):* ${data.totalAssociations}`,
    `🔧 *Model:* ${data.model}`,
    `🏷️ *Serial Number:* ${data.serialNumber}`,
    `💾 *Firmware:* ${data.softwareVersion}`,
    `📍 *Tag:* ${data.lokasi}`
  ];
  return waWrap('📡 *STATUS ONU*', lines.join('\n'));
}

function formatCekTerhubung(data) {
  if (!data) return waWrap('👥 *PERANGKAT TERHUBUNG*', '❌ Data tidak tersedia.');
  const list = data.connectedUsers || [];

  if (list.length === 0) {
    return waWrap('👥 *PERANGKAT TERHUBUNG*', '⚠️ Tidak ada entri host/perangkat terhubung di data ONU.');
  }

  const content = `📊 *${list.length} perangkat tercatat:*\n`;
  const rows = list.slice(0, 25).map((u, i) => {
    const num = String(i + 1).padStart(2, '0');
    return `${num}. 📱 ${u.hostname}\n   🌐 ${u.ip} | ${u.status}`;
  }).join('\n\n');
  const tail = list.length > 25 ? `\n\n_…dan ${list.length - 25} perangkat lainnya_` : '';
  return waWrap('👥 *PERANGKAT TERHUBUNG*', content + rows + tail);
}

function formatBillingSummary(stats) {
  const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });

  return waWrap(
    '💰 *RINGKASAN BILLING*',
    `📈 *Total Pendapatan:* ${formatter.format(stats.totalRevenue)}\n` +
    `📅 *Bulan Ini:* ${formatter.format(stats.thisMonth)}\n` +
    `⏳ *Piutang (Pending):* ${formatter.format(stats.pendingAmount)}\n` +
    `🧾 *Tagihan Belum Lunas:* ${stats.unpaidCount} invoice\n\n` +
    `💡 _Gunakan perintah lain untuk detail._`
  );
}

function formatCustomerInvoices(invoices, name) {
  const title = `🧾 *STATUS TAGIHAN*\n👤 *${name}*`;
  if (!invoices || invoices.length === 0) return waWrap(title, "✅ Tidak ada tagihan. Terima kasih!");

  const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });

  const list = invoices.map(inv => {
    const status = inv.status === 'paid' ? '✅ LUNAS' : '❌ BELUM BAYAR';
    return `📅 *Periode:* ${inv.period_month}/${inv.period_year}\n💰 *Total:* ${formatter.format(inv.amount)}\n📌 *Status:* ${status}\n🆔 *ID:* ${inv.id}`;
  }).join('\n\n');

  return waWrap(title, list + `\n\n💡 _Gunakan ID Tagihan saat konfirmasi pembayaran_`);
}

function formatActiveMikrotik(pppoe, hotspot) {
  const { sep } = waBrand();
  const p = `👥 *PPPoE Active:* ${pppoe.length} user\n` + pppoe.slice(0, 10).map(u => `  ◦ ${u.name} (${u.address})`).join('\n') + (pppoe.length > 10 ? '\n  _...dll_' : '');
  const h = `\n\n🔥 *Hotspot Active:* ${hotspot.length} user\n` + hotspot.slice(0, 10).map(u => `  ◦ ${u.user} (${u.address})`).join('\n') + (hotspot.length > 10 ? '\n  _...dll_' : '');
  return waWrap('🌐 *MIKROTIK ACTIVE*', p + h);
}

export function getWhatsappAdminNumbers() {
  const primary = getSetting('whatsapp_admin_numbers', []);
  let list = [];
  if (Array.isArray(primary)) {
    list = [...primary];
  } else if (typeof primary === 'string' && primary.trim()) {
    list = primary.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  } else {
    const legacy = getSetting('admins', []);
    if (Array.isArray(legacy)) {
      list = [...legacy];
    } else if (typeof legacy === 'string' && legacy.trim()) {
      list = legacy.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    }
  }

  // Fallback / Tambahan ke company_phone
  const companyPhone = getSetting('company_phone', '');
  if (companyPhone && !list.some(p => String(p).replace(/\D/g, '') === String(companyPhone).replace(/\D/g, ''))) {
    list.push(companyPhone);
  }

  // Tambahkan nomor dari tabel admins di SQLite jika ada
  try {
    const db = require('../config/database.js');
    const adminRows = db.prepare("SELECT phone FROM admins WHERE is_active = 1 AND phone IS NOT NULL AND phone != ''").all();
    for (const row of adminRows) {
      if (row.phone && !list.includes(row.phone)) {
        list.push(row.phone);
      }
    }
  } catch (e) {}

  return list;
}

export function loadWhatsappAdminSet() {
  const list = getWhatsappAdminNumbers();
  const set = new Set();
  for (const n of list) {
    const s = String(n).trim();
    const digits = s.replace(/\D/g, '');
    if (digits.length >= 8) {
      for (const c of customerDevice.expandTagCandidates(digits)) {
        set.add(c);
        set.add(`${c}@s.whatsapp.net`);
        set.add(`${c}@c.us`);
      }
    } else if (s) {
      set.add(s);
      set.add(`${s}@s.whatsapp.net`);
      set.add(`${s}@c.us`);
    }
  }
  return set;
}

/** 
 * Admin dikenali dari nomor WA (mendukung format @s.whatsapp.net, senderPn, participant, dan pemetaan @lid).
 */
export function isWhatsappAdminKey(key, adminSet, lidStore = null, custSvc = null) {
  if (!adminSet || adminSet.size === 0) return false;
  if (!key) return false;

  const checkDigitsMatch = (digits) => {
    if (!digits || typeof digits !== 'string') return false;
    const clean = digits.replace(/\D/g, '');
    if (clean.length < 8) return false;
    for (const c of customerDevice.expandTagCandidates(clean)) {
      if (adminSet.has(c)) return true;
    }
    return false;
  };

  const checkJidMatch = (jid) => {
    if (!jid || typeof jid !== 'string') return false;
    const cleanJid = jid.toLowerCase().trim();
    if (adminSet.has(cleanJid)) return true;
    const [rawUser] = cleanJid.split('@');
    const user = (rawUser || '').split(':')[0].split('.')[0];
    const digits = user.replace(/\D/g, '');
    if (digits && checkDigitsMatch(digits)) return true;
    return false;
  };

  if (typeof key === 'string') {
    if (checkJidMatch(key)) return true;
    if (lidStore) {
      const mapped = lidStore.get(key);
      if (mapped && (checkDigitsMatch(mapped) || adminSet.has(String(mapped).toLowerCase()))) return true;
    }
    return false;
  }

  const nk = normalizeKey(key);

  // 1. Cek senderPn (JID nomor pada multi-device)
  if (nk.senderPn && checkJidMatch(nk.senderPn)) return true;

  // 2. Cek remoteJid
  if (nk.remoteJid && checkJidMatch(nk.remoteJid)) return true;

  // 3. Cek participant (untuk pesan grup / broadcast)
  const participant = key.participant || (typeof key === 'object' && key.participant);
  if (participant && typeof participant === 'string' && checkJidMatch(participant)) return true;

  // 4. Cek melalui lidStore jika pesan datang dari @lid atau memiliki senderLid
  if (lidStore) {
    const checkLid = (lidJid) => {
      if (!lidJid) return false;
      const mapped = lidStore.get(lidJid);
      if (mapped) {
        if (checkDigitsMatch(mapped) || adminSet.has(String(mapped).toLowerCase())) return true;
        if (custSvc) {
          const cust = custSvc.findCustomerByAny(mapped);
          if (cust && cust.phone && checkDigitsMatch(cust.phone)) return true;
        }
      }
      return false;
    };

    if (nk.remoteJid && nk.remoteJid.includes('@lid')) {
      if (checkLid(nk.remoteJid)) return true;
    }
    if (nk.senderLid && nk.senderLid.includes('@lid')) {
      if (checkLid(nk.senderLid)) return true;
    }
  }

  return false;
}

export function parseCommand(text, isAdmin = false) {
  const t = String(text || '').trim();
  if (!t) return null;
  const parts = t.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const rest = t.slice(parts[0].length).trim();

  // Customer / General Commands
  if (['menu', 'bantuan', 'help', '/menu', '!menu', '#menu'].includes(cmd)) return { cmd: 'menu', rest: '' };

  // Admin Commands (Ditandai admin: true & adminOnly: true)
  if (['admin', 'adminmenu', 'menuadmin', '/admin', '/adminmenu', '!admin', '!adminmenu', '#admin', '#adminmenu'].includes(cmd)) {
    // Jika format "admin 0812345678" atau "admin daftar 08123456", perlakukan sebagai perintah pendaftaran/binding
    if (parts.length >= 2 && /^\d+$/.test(parts[1].replace(/\D/g, ''))) {
      return { cmd: 'daftar', rest: parts.slice(1).join(' ') };
    }
    return { cmd: 'adminmenu', admin: true, adminOnly: true, rest: '' };
  }

  if (['listonu', 'listdevice', 'daftarperangkat'].includes(cmd)) {
    return { cmd: 'listonu', admin: true, adminOnly: true };
  }

  if (['topup', 'topupagent', 'tfagent', 'transferagent', 'depositagent'].includes(cmd) && parts.length >= 3) {
    return { cmd: 'topupagent', admin: true, adminOnly: true, agentKey: parts[1], amount: parts[2], note: parts.slice(3).join(' ') };
  }

  // Admin Mikrotik
  if (cmd === 'mtactive') return { cmd: 'mtactive', admin: true, adminOnly: true };
  if (cmd === 'kickuser' && parts.length >= 2) return { cmd: 'kickuser', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'addpppoe' && parts.length >= 4) return { cmd: 'addpppoe', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'editpppoe' && parts.length >= 3) return { cmd: 'editpppoe', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'delpppoe' && parts.length >= 2) return { cmd: 'delpppoe', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'addhotspot' && parts.length >= 4) return { cmd: 'addhotspot', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'vcr' && parts.length >= 3) return { cmd: 'vcr', admin: true, adminOnly: true, args: parts.slice(1) };
  if (cmd === 'delhotspot' && parts.length >= 2) return { cmd: 'delhotspot', admin: true, adminOnly: true, args: parts.slice(1) };

  // Admin Billing & Pelanggan
  if (cmd === 'ringkasan') return { cmd: 'ringkasan', admin: true, adminOnly: true };
  if (cmd === 'lunas' && parts.length >= 2) return { cmd: 'lunas', admin: true, adminOnly: true, targetId: rest || parts.slice(1).join(' ') };
  if (cmd === 'generate' && parts.length >= 3) return { cmd: 'generate', admin: true, adminOnly: true, month: parts[1], year: parts[2] };
  if (cmd === 'isolir' && parts.length >= 2) return { cmd: 'isolir', admin: true, adminOnly: true, targetId: parts[1] };
  if (cmd === 'buka' && parts.length >= 2) return { cmd: 'buka', admin: true, adminOnly: true, targetId: parts[1] };

  // Admin Device ONU dengan spesifik TAG
  if (['info', 'cekstatus', 'cekonu', 'statusonu'].includes(cmd) && parts.length >= 2) {
    return { cmd: 'info', admin: true, adminOnly: true, targetTag: parts[1], rest: '' };
  }
  if (cmd === 'cekterhubung' && parts.length >= 2) {
    return { cmd: 'cekterhubung', admin: true, adminOnly: true, targetTag: parts[1] };
  }
  if ((cmd === 'reboot' || cmd === 'restartonu') && parts.length >= 2) {
    return { cmd: 'reboot', admin: true, adminOnly: true, targetTag: parts[1] };
  }
  if (cmd === 'gantissid' && parts.length >= 3) {
    return { cmd: 'gantissid', admin: true, adminOnly: true, targetTag: parts[1], rest: parts.slice(2).join(' ') };
  }
  if (cmd === 'gantisandi' && parts.length >= 3) {
    return { cmd: 'gantisandi', admin: true, adminOnly: true, targetTag: parts[1], rest: parts.slice(2).join(' ') };
  }

  // Customer Commands
  if (cmd === 'cektagihan') return { cmd: 'cektagihan', rest: '' };
  if (['info', 'cekstatus', 'cekonu', 'statusonu'].includes(cmd)) return { cmd: 'info', rest: '' };
  if (cmd === 'cekterhubung') return { cmd: 'cekterhubung', rest: '' };
  if (cmd === 'gantissid') return { cmd: 'gantissid', rest };
  if (cmd === 'gantisandi') return { cmd: 'gantisandi', rest };
  if (cmd === 'daftar' || cmd === 'link') return { cmd: 'daftar', rest };
  if (cmd === 'reboot' || cmd === 'restartonu') return { cmd: 'reboot', rest: '' };
  return null;
}

async function resolveTargetTagForAdmin(tagToken) {
  if (!tagToken) return null;

  // 1. Coba cari di database billing dulu (by name, pppoe, phone, etc)
  const cust = customerSvc.findCustomerByAny(tagToken);
  if (cust) return cust.genieacs_tag || cust.pppoe_username || cust.phone || tagToken;

  return tagToken;
}

function formatListOnu(devices) {
  const companyHeader = getSetting('company_header', 'Billing System');
  const footerInfo = getSetting('footer_info', 'Internet Tanpa Batas');

  const header = `📱 *DAFTAR ONU BER-TAG*
${'─'.repeat(30)}
📊 *${companyHeader}*
${'─'.repeat(30)}
`;
  const footer = `
${'─'.repeat(30)}
${footerInfo}`;

  if (!devices || devices.length === 0) {
    return header + `❌ Tidak ada perangkat dengan tag.` + footer;
  }

  const content = `📊 *${devices.length} perangkat ditemukan:*
`;
  const lines = devices.map((d, i) => {
    const num = String(i + 1).padStart(2, '0');
    const tags = Array.isArray(d._tags) ? d._tags.join(', ') : String(d._tags || '-');
    
    let pppoeUsername = '-';
    try {
      if (d.InternetGatewayDevice?.WANDevice) {
        for (const wanKey of Object.keys(d.InternetGatewayDevice.WANDevice)) {
          if (wanKey.startsWith('_')) continue;
          const wanDev = d.InternetGatewayDevice.WANDevice[wanKey];
          if (wanDev?.WANConnectionDevice) {
            for (const connKey of Object.keys(wanDev.WANConnectionDevice)) {
              if (connKey.startsWith('_')) continue;
              const connDev = wanDev.WANConnectionDevice[connKey];
              if (connDev?.WANPPPConnection) {
                for (const pppKey of Object.keys(connDev.WANPPPConnection)) {
                  if (pppKey.startsWith('_')) continue;
                  const pppConn = connDev.WANPPPConnection[pppKey];
                  if (pppConn?.Username?._value) {
                    pppoeUsername = pppConn.Username._value;
                    break;
                  }
                }
              }
              if (pppoeUsername !== '-') break;
            }
          }
          if (pppoeUsername !== '-') break;
        }
      }
      if (pppoeUsername === '-' && d.Device?.PPP?.Interface) {
        for (const pppKey of Object.keys(d.Device.PPP.Interface)) {
          if (pppKey.startsWith('_')) continue;
          const pppInt = d.Device.PPP.Interface[pppKey];
          if (pppInt?.Username?._value) {
            pppoeUsername = pppInt.Username._value;
            break;
          }
        }
      }
    } catch (_) {}

    const li = d._lastInform ? formatDateLocal(d._lastInform) : '-';
    return `${num}. 🏷️ *${tags}*
   � PPPoE: ${pppoeUsername}
   ⏱️ Last inform: ${li}`;
  }).join('\n\n');

  return header + content + lines + footer;
}

function splitWaChunks(text, maxLen = 3500) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= maxLen) {
      chunks.push(rest);
      break;
    }
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.5) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks;
}

/** Kirim notifikasi ke pelanggan saat admin mengubah SSID/Password */
async function notifyCustomer(sock, lidStore, tag, message) {
  try {
    const text = waAutoWrap(message);
    const normalizeDigitsTo62 = (raw) => {
      let digits = String(raw || '').replace(/\D/g, '');
      if (!digits) return '';
      if (digits.startsWith('0')) digits = '62' + digits.slice(1);
      else if (!digits.startsWith('62')) digits = '62' + digits;
      return digits;
    };
    // Cari JID pelanggan berdasarkan tag
    const customerJid = lidStore.getByTag(tag);
    if (customerJid) {
      await sock.sendMessage(customerJid, { text });
      return true;
    }
    // Jika tidak ditemukan di lidStore, coba kirim ke nomor tag langsung
    let phoneNumber = normalizeDigitsTo62(tag);
    if (phoneNumber.length < 10) {
      const cust = customerSvc.findCustomerByAny(tag);
      if (cust && cust.phone) phoneNumber = normalizeDigitsTo62(cust.phone);
    }
    if (phoneNumber.length >= 10) {
      const directJid = `${phoneNumber}@s.whatsapp.net`;
      await sock.sendMessage(directJid, { text });
      return true;
    }
    return false;
  } catch (e) {
    logger.error('Gagal mengirim notifikasi ke pelanggan:', e.message || e);
    return false;
  }
}

function getMenuText() {
  const { companyHeader, footerInfo, sep } = waBrand();
  return `📱 *MENU PELANGGAN*
${sep}
🏢 *${companyHeader}*
${sep}

📋 *Perintah Tersedia:*

🧾 \`menu\` — Tampilkan bantuan ini
📡 \`info\` / \`cekstatus\` — Status ONU Anda
💳 \`cektagihan\` — Lihat status tagihan
👥 \`cekterhubung\` — Daftar host terhubung
📶 \`gantissid\` _nama_ — Ubah nama WiFi
🔑 \`gantisandi\` _sandi_ — Ubah password
🔄 \`reboot\` — Restart ONU
🔗 \`daftar\` _tag/nomor_ — Bind nomor WA

${sep}
${footerInfo ? footerInfo : '💡 *Contoh:* `cektagihan`'}`;
}

function getAdminMenuText() {
  const { companyHeader, footerInfo, sep } = waBrand();
  return `🛠️ *MENU ADMIN*
${sep}
🏢 *${companyHeader}*
${sep}



📡 *MikroTik:*
🟢 \`mtactive\` — User active saat ini
✂️ \`kickuser\` _user_ — Putus session active
➕ \`addpppoe\` _user pass profile_
📝 \`editpppoe\` _user profile_
🗑️ \`delpppoe\` _user_
➕ \`addhotspot\` _user pass profile_
🎟️ \`vcr\` _kode profile_ — User=Pass + Comment
🗑️ \`delhotspot\` _user_

💰 *Billing:*
📊 \`ringkasan\` — Statistik billing
✅ \`lunas\` _ID_ — Tandai lunas ID tagihan
🧾 \`generate\` _bln thn_ — Generate tagihan

👥 *Pelanggan:*
⛔ \`isolir\` _ID_ — Suspend pelanggan
🟢 \`buka\` _ID_ — Aktifkan pelanggan

📱 *Device ONU:*
📋 \`listonu\` — Daftar semua ONU
📡 \`info\` / \`cekstatus\` _TAG_ — Status ONU
🔄 \`reboot\` _TAG_ — Restart ONU
📶 \`gantissid\` _TAG_ _namaSSID_ — Ubah SSID ONU
🔑 \`gantisandi\` _TAG_ _password_ — Ubah password ONU (min 8)


${sep}
${footerInfo ? footerInfo : '💡 _Tanpa TAG = perintah untuk device yang terikat ke WA Anda._'}`;
}

export const whatsappStatus = {
  connection: 'connecting',
  qr: null,
  user: null,
  lastUpdate: getCurrentDateInTimezone()
};

let currentSock = null;
let qrShownSinceStart = false;
let notifiedAdminForQr = false;
let reconnectTimeout = null;

function loadWhatsappAdminSendList() {
  const list = getWhatsappAdminNumbers();
  const out = [];
  const seen = new Set();
  for (const n of list) {
    let digits = String(n).replace(/\D/g, '');
    if (!digits) continue;
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    if (digits.length < 8) continue;
    if (seen.has(digits)) continue;
    seen.add(digits);
    out.push(digits);
  }
  return out;
}

/**
 * Send monitoring alert to admin and technicians
 * @param {string} message - Alert message to send
 * @param {string} priority - Priority level: 'high', 'medium', 'low'
 */
export async function sendMonitoringAlert(message, priority = 'medium') {
  const type = getSetting('whatsapp_gateway_type', 'local');
  const isReady = type === 'external'
    ? whatsappStatus.connection === 'open'
    : (currentSock && whatsappStatus.connection === 'open');

  if (!isReady) {
    logger.warn('[WhatsApp] Bot belum siap (koneksi belum terbuka), tidak dapat mengirim alert monitoring');
    return { success: false, message: 'Bot belum siap' };
  }

  try {
    const priorityIcon = priority === 'high' ? '🚨' : priority === 'medium' ? '⚠️' : 'ℹ️';
    const formattedMessage = `${priorityIcon} *MONITORING ALERT*\n\n${message}`;

    // Get admin numbers from settings
    const adminNumbers = getWhatsappAdminNumbers();

    // Get technician numbers from database (active technicians only)
    const techSvc = require('./techService');
    const technicians = techSvc.getAllTechnicians();
    const techNumbers = technicians
      .filter(tech => tech.is_active === 1 && tech.phone)
      .map(tech => {
        let phone = String(tech.phone || '').replace(/\D/g, '');
        // Convert 08xxx to 628xxx
        if (phone.startsWith('0')) {
          phone = '62' + phone.slice(1);
        }
        return phone;
      })
      .filter(Boolean);

    const toJid = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return '';
      if (s.includes('@')) return s;
      let digits = s.replace(/\D/g, '');
      if (!digits) return '';
      if (digits.startsWith('0')) digits = '62' + digits.slice(1);
      if (digits.length < 8) return '';
      return `${digits}@s.whatsapp.net`;
    };

    const adminJids = Array.from(new Set((adminNumbers || []).map(toJid).filter(Boolean)));
    const techJids = Array.from(new Set((techNumbers || []).map(toJid).filter(Boolean)));
    const recipients = Array.from(new Set([...adminJids, ...techJids]));

    if (recipients.length === 0) {
      logger.warn('[WhatsApp] Tidak ada nomor penerima alert monitoring yang dikonfigurasi');
      return { success: false, message: 'Tidak ada penerima yang dikonfigurasi' };
    }

    logger.info(`[WhatsApp] Mengirim alert monitoring ke ${recipients.length} penerima (${adminJids.length} admin, ${techJids.length} teknisi)`);

    const results = [];
    for (const jid of recipients) {
      try {
        const success = await sendWA(jid, formattedMessage);
        results.push({ jid, success });
        if (success) {
          logger.info(`[WhatsApp] Alert monitoring terkirim ke ${jid}`);
        } else {
          logger.error(`[WhatsApp] Gagal mengirim alert ke ${jid}`);
        }
      } catch (error) {
        results.push({ jid, success: false, error: error.message });
        logger.error(`[WhatsApp] Gagal mengirim alert ke ${jid}: ${error.message}`);
      }
    }

    const successCount = results.filter(r => r.success).length;
    return {
      success: successCount > 0,
      message: `Alert terkirim ke ${successCount}/${recipients.length} penerima (${adminJids.length} admin, ${techJids.length} teknisi)`,
      results
    };
  } catch (error) {
    logger.error(`[WhatsApp] Error mengirim monitoring alert: ${error.message}`);
    return { success: false, message: error.message };
  }
}

export async function sendWA(to, text) {
  const type = getSetting('whatsapp_gateway_type', 'local');
  if (type === 'external') {
    const WhatsAppGatewayClient = require('./whatsappGatewayClient.js');
    return WhatsAppGatewayClient.sendText(to, text);
  }

  if (!currentSock || whatsappStatus.connection !== 'open') {
    logger.warn('WhatsApp: Gagal kirim pesan, bot belum terhubung.');
    return false;
  }
  try {
    let digits = to.replace(/\D/g, '');
    if (digits.startsWith('0')) {
      digits = '62' + digits.slice(1);
    }
    const jid = to.includes('@') ? to : `${digits}@s.whatsapp.net`;
    await currentSock.sendMessage(jid, { text });
    return true;
  } catch (e) {
    logger.error('Gagal kirim WA:', e.message);
    return false;
  }
}

export async function sendWAImage(to, imageBuffer, caption = '') {
  const type = getSetting('whatsapp_gateway_type', 'local');
  if (type === 'external') {
    const WhatsAppGatewayClient = require('./whatsappGatewayClient.js');
    return WhatsAppGatewayClient.sendImage(to, imageBuffer, caption);
  }

  if (!currentSock || whatsappStatus.connection !== 'open') {
    logger.warn('WhatsApp: Gagal kirim pesan, bot belum terhubung.');
    return false;
  }
  try {
    let digits = String(to || '').replace(/\D/g, '');
    if (digits.startsWith('0')) {
      digits = '62' + digits.slice(1);
    }
    const jid = String(to || '').includes('@') ? String(to) : `${digits}@s.whatsapp.net`;
    const img = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer || []);
    if (!img.length) return false;
    await currentSock.sendMessage(jid, { image: img, caption: String(caption || '') });
    return true;
  } catch (e) {
    logger.error('Gagal kirim WA image:', e.message);
    return false;
  }
}

export async function restartWhatsAppBot() {
  logger.info('WhatsApp: Memulai ulang bot...');
  
  // Hentikan runner jika berjalan
  try {
    const WhatsAppGatewayRunner = require('./whatsappGatewayRunner.js');
    WhatsAppGatewayRunner.stop();
  } catch (e) {
    // Abaikan jika ada error
  }

  if (global.waGatewayInterval) {
    clearInterval(global.waGatewayInterval);
    global.waGatewayInterval = null;
  }

  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }

  if (currentSock) {
    try {
      currentSock.ev.removeAllListeners();
      currentSock.end();
    } catch (e) {
      logger.error('WhatsApp: Gagal menghentikan socket lama:', e.message);
    }
    currentSock = null;
  }
  // Beri jeda sedikit agar socket lama benar-benar tertutup
  setTimeout(() => {
    startWhatsAppBot();
  }, 1000);
}

/**
 * Mengambil versi WhatsApp Web terbaru langsung dari server WhatsApp (fetchLatestWaWebVersion)
 * untuk mencegah error 405 Connection Failure akibat versi bawaan Baileys yang kedaluwarsa,
 * dengan fallback otomatis ke fetchLatestBaileysVersion() jika pengambilan gagal.
 */
export async function resolveBaileysWaVersion({
  fetchWaWeb = fetchLatestWaWebVersion,
  fetchFallback = fetchLatestBaileysVersion,
  log = logger
} = {}) {
  try {
    const waWebResult = await fetchWaWeb({});
    if (
      waWebResult &&
      Array.isArray(waWebResult.version) &&
      waWebResult.version.length === 3 &&
      !waWebResult.error
    ) {
      log?.info?.(`[WA] Menggunakan versi WA Web terbaru: ${waWebResult.version.join('.')}`);
      return {
        version: waWebResult.version,
        isLatest: Boolean(waWebResult.isLatest),
        source: 'wa-web'
      };
    }
    const errDetail = waWebResult?.error?.message || 'Versi WA Web tidak valid';
    log?.warn?.(`[WA] fetchLatestWaWebVersion gagal (${errDetail}), fallback ke fetchLatestBaileysVersion...`);
  } catch (err) {
    log?.warn?.(`[WA] fetchLatestWaWebVersion error (${err?.message || err}), fallback ke fetchLatestBaileysVersion...`);
  }

  const fallbackResult = await fetchFallback();
  log?.info?.(`[WA] Menggunakan versi fallback Baileys: ${fallbackResult?.version?.join?.('.') || 'unknown'}`);
  return {
    version: fallbackResult.version,
    isLatest: Boolean(fallbackResult.isLatest),
    source: 'baileys-default'
  };
}

export async function startWhatsAppBot() {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }

  const type = getSetting('whatsapp_gateway_type', 'local');
  if (type === 'external') {
    logger.info('WhatsApp: Menjalankan mode WhatsApp Gateway Eksternal. Socket lokal dinonaktifkan.');
    whatsappStatus.connection = 'connecting';
    whatsappStatus.qr = null;
    whatsappStatus.user = { id: getSetting('whatsapp_gateway_instance', 'external-session') };

    // Lakukan check status awal
    const WhatsAppGatewayClient = require('./whatsappGatewayClient.js');
    const config = WhatsAppGatewayClient.getConfig();

    // Auto-start Evolution API jika dijalankan di localhost
    const isLocalhost = config.url && (config.url.includes('localhost') || config.url.includes('127.0.0.1'));
    if (isLocalhost) {
      try {
        const WhatsAppGatewayRunner = require('./whatsappGatewayRunner.js');
        WhatsAppGatewayRunner.start(config);
      } catch (e) {
        logger.error('[WA Bot] Gagal menjalankan Evolution API:', e.message);
      }
    }

    const isOnline = await WhatsAppGatewayClient.checkStatus();
    whatsappStatus.connection = isOnline ? 'open' : 'connecting';
    whatsappStatus.lastUpdate = getCurrentDateInTimezone();

    // Jalankan interval health check setiap 30 detik
    if (global.waGatewayInterval) {
      clearInterval(global.waGatewayInterval);
    }
    global.waGatewayInterval = setInterval(async () => {
      try {
        const online = await WhatsAppGatewayClient.checkStatus();
        whatsappStatus.connection = online ? 'open' : 'connecting';
        whatsappStatus.lastUpdate = getCurrentDateInTimezone();
      } catch (e) {
        whatsappStatus.connection = 'connecting';
      }
    }, 30000);
    return;
  }

  if (currentSock) {
    try {
      currentSock.ev.removeAllListeners();
      currentSock.end();
    } catch (e) {
      logger.error('WhatsApp: Gagal menghentikan socket lama:', e.message);
    }
    currentSock = null;
  }

  const authFolder = path.resolve(projectRoot, getSetting('whatsapp_auth_folder', 'auth_info_baileys'));
  const lidMapPath = path.resolve(projectRoot, getSetting('whatsapp_lid_map_file', 'data/wa-lid-map.json'));
  const lidStore = new WaLidStore(lidMapPath);

  const { state, saveCreds } = await useMultiFileAuthState(authFolder);
  const { version } = await resolveBaileysWaVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: [getSetting('company_header', 'Billing System'), 'Chrome', '1.0.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    getMessage: true,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000,
    logger: pino({ level: 'silent' })
  });

  currentSock = sock;

  sock.ev.on('creds.update', (...args) => {
    if (sock !== currentSock) return;
    saveCreds(...args);
  });

  sock.ev.on('connection.update', (update) => {
    if (sock !== currentSock) return;
    const { connection, lastDisconnect, qr } = update;
    whatsappStatus.lastUpdate = getCurrentDateInTimezone();

    if (qr) {
      whatsappStatus.qr = qr;
      whatsappStatus.connection = 'qr';
      if (!qrShownSinceStart) {
        qrShownSinceStart = true;
        notifiedAdminForQr = false;
        logger.info(`[WA] QR Code Baru Dihasilkan: ${qr.slice(0, 20)}...`);
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection) {
      logger.info(`[WA] Connection Update: ${connection}`);
    }

    if (connection === 'close') {
      whatsappStatus.qr = null;
      whatsappStatus.user = null;

      // Hapus listeners dari socket yang baru saja putus agar tidak memicu event penutup tambahan
      try {
        sock.ev.removeAllListeners();
        sock.end();
      } catch (e) {}

      if (currentSock === sock) {
        currentSock = null;
      }

      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      whatsappStatus.connection = code === DisconnectReason.loggedOut ? 'loggedOut' : 'connecting';

      logger.warn(
        `WhatsApp terputus (kode ${code}). ` +
        (code === DisconnectReason.loggedOut
          ? 'Sesi logout — hapus folder auth dan pindai QR lagi.'
          : 'Mencoba reconnect dalam 5 detik...')
      );
      if (shouldReconnect) {
        if (reconnectTimeout) clearTimeout(reconnectTimeout);
        reconnectTimeout = setTimeout(() => startWhatsAppBot(), 5000);
      }
    } else if (connection === 'open') {
      whatsappStatus.qr = null;
      whatsappStatus.connection = 'open';
      whatsappStatus.user = sock.user;
      logger.info('WhatsApp bot terhubung');

      if (qrShownSinceStart && !notifiedAdminForQr) {
        notifiedAdminForQr = true;
        const toList = loadWhatsappAdminSendList();
        if (toList.length > 0) {
          const wid = sock.user?.id ? String(sock.user.id).split(':')[0] : '-';
          const body =
            `✅ QR berhasil dipindai dan bot sudah aktif.\n\n` +
            `Nomor Bot: ${wid}\n` +
            `Waktu: ${getNowLocal()}\n\n` +
            `Silakan gunakan menu Admin untuk fitur billing, notifikasi, dan broadcast.\n\n` +
            `Terima kasih atas dukungannya.`;
          const msg = waWrap('🤖 *WHATSAPP BOT AKTIF*', body);
          for (const digits of toList) {
            const jid = `${digits}@s.whatsapp.net`;
            sock.sendMessage(jid, { text: msg }).catch(() => { });
          }
        }
        qrShownSinceStart = false;
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (sock !== currentSock) return;
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        const remote = m.key.remoteJid;
        if (!remote || remote.endsWith('@g.us')) continue;

        const text = getMessageText(m) || '';
        const timestamp = m.messageTimestamp
          ? (typeof m.messageTimestamp === 'number' ? m.messageTimestamp : m.messageTimestamp.low)
          : Math.floor(Date.now() / 1000);
        const fromMe = m.key.fromMe ? 1 : 0;
        const id = m.key.id;

        // Simpan pesan ke database lokal SQLite
        try {
          const db = require('../config/database.js');
          const name = m.pushName || '';
          let unread = 0;
          if (!fromMe) {
            const existing = db.prepare('SELECT unread_count FROM whatsapp_chats WHERE jid = ?').get(remote);
            unread = (existing ? existing.unread_count : 0) + 1;
          }

          db.prepare(`
            INSERT INTO whatsapp_chats (jid, name, unread_count, last_message_text, last_message_timestamp)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
              name = CASE WHEN excluded.name != '' THEN excluded.name ELSE name END,
              unread_count = excluded.unread_count,
              last_message_text = excluded.last_message_text,
              last_message_timestamp = excluded.last_message_timestamp
          `).run(remote, name, unread, text, timestamp);

          db.prepare(`
            INSERT OR IGNORE INTO whatsapp_messages (id, chat_jid, from_me, text, timestamp)
            VALUES (?, ?, ?, ?, ?)
          `).run(id, remote, fromMe, text, timestamp);
        } catch (dbErr) {
          logger.error('[WA DB Log Error]: ' + dbErr.message);
        }

        // Tentukan helper reply di awal agar tersedia untuk pengecekan rate limit
        const reply = async (msg) => {
          await sock.sendMessage(remote, { text: waAutoWrap(msg) }, { quoted: m });
        };

        if (m.key.fromMe) continue;
        if (!text) continue;

        const adminSet = loadWhatsappAdminSet();
        const isAdmin = isWhatsappAdminKey(m.key, adminSet, lidStore, customerSvc);
        const parsed = parseCommand(text, isAdmin);
        if (!parsed) continue;

        // Rate Limiting Check
        const phone = getPhoneFromKey(m.key);
        if (phone) {
          // Cek command cooldown (2 detik)
          const cooldownCheck = checkCommandCooldown(phone);
          if (!cooldownCheck.allowed) {
            await reply(`⏳ Mohon tunggu *${cooldownCheck.waitTime} detik* sebelum mengirim perintah lagi.`);
            logger.warn(`[WhatsApp Bot] Rate limit cooldown triggered for ${phone}`);
            continue;
          }

          // Cek rate limit per menit (10 perintah)
          const rateLimitCheck = checkRateLimit(phone);
          if (!rateLimitCheck.allowed) {
            await reply(`⚠️ Anda telah mencapai batas perintah. Tunggu *${rateLimitCheck.waitTime} detik* sebelum mencoba lagi.`);
            logger.warn(`[WhatsApp Bot] Rate limit exceeded for ${phone}`);
            continue;
          }

          // Log rate limit info
          if (rateLimitCheck.remaining <= 3) {
            logger.info(`[WhatsApp Bot] Rate limit warning for ${phone}: ${rateLimitCheck.remaining} commands remaining`);
          }
        }

        // Pengecekan hak akses perintah Admin
        if (parsed.adminOnly && !isAdmin) {
          await reply(
            '❌ *Akses Ditolak*\n\n' +
            'Perintah ini khusus untuk nomor Admin yang terdaftar di `whatsapp_admin_numbers`.\n\n' +
            'Jika WhatsApp Anda menggunakan ID akun/LID, silakan tautkan nomor admin Anda sekali dengan mengetik:\n' +
            '`daftar NOMOR_ADMIN`\n' +
            '*(contoh: daftar 085179966227)*\n\n' +
            'Setelah itu, ulangi perintah Anda.'
          );
          continue;
        }

        if (parsed.cmd === 'menu') {
          let body = getMenuText();
          if (isAdmin) body += '\n\n_Anda admin — ketik `admin` untuk perintah kelola semua tag._';
          const phone = getPhoneFromKey(m.key);
          const agent = phone ? agentSvc.getAgentByPhone(phone) : null;

          await reply(body);
          continue;
        }

        if (parsed.cmd === 'adminmenu') {
          await reply(getAdminMenuText());
          continue;
        }

        if (parsed.cmd === 'listonu' && parsed.admin) {
          let res = await customerDevice.listDevicesWithTags(300);
          if (!res.ok || !res.devices || res.devices.length === 0) {
            res = await customerDevice.listAllDevices(300);
          }
          if (!res.ok) {
            await reply('❌ ' + (res.message || 'Gagal mengambil daftar.'));
            continue;
          }
          const body = formatListOnu(res.devices || []);
          const chunks = splitWaChunks(body);
          for (const ch of chunks) {
            await reply(ch);
          }
          continue;
        }

        // Admin MikroTik Logic
        if (parsed.admin && parsed.cmd === 'mtactive') {
          try {
            const pppoe = await mikrotikSvc.getPppoeActive();
            const hotspot = await mikrotikSvc.getHotspotActive();
            await reply(formatActiveMikrotik(pppoe, hotspot));
          } catch (e) {
            await reply('❌ Gagal mengambil data aktif: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'kickuser') {
          try {
            const [user] = parsed.args;
            const pk = await mikrotikSvc.kickPppoeUser(user);
            const hk = await mikrotikSvc.kickHotspotUser(user);
            if (pk || hk) await reply(`✅ Session user *${user}* berhasil diputus.`);
            else await reply(`❌ User *${user}* tidak ditemukan di session aktif.`);
          } catch (e) {
            await reply('❌ Gagal kick user: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'addpppoe') {
          try {
            const [user, pass, profile] = parsed.args;
            await mikrotikSvc.addPppoeSecret({ name: user, password: pass, profile, service: 'pppoe' });
            await reply(`✅ PPPoE Secret *${user}* berhasil ditambahkan.`);
          } catch (e) {
            await reply('❌ Gagal tambah PPPoE: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'editpppoe') {
          try {
            const [user, profile] = parsed.args;
            await mikrotikSvc.setPppoeProfile(user, profile);
            await reply(`✅ Profile PPPoE *${user}* berhasil diubah ke *${profile}* dan session aktif telah diputus.`);
          } catch (e) {
            await reply('❌ Gagal edit PPPoE: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'delpppoe') {
          try {
            const [user] = parsed.args;
            const secrets = await mikrotikSvc.getPppoeSecrets();
            const found = secrets.find(s => s.name === user);
            if (!found) return await reply(`❌ User *${user}* tidak ditemukan.`);
            await mikrotikSvc.deletePppoeSecret(found['.id'] || found.id);
            await mikrotikSvc.kickPppoeUser(user);
            await reply(`✅ PPPoE Secret *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus PPPoE: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'addhotspot') {
          try {
            const [user, pass, profile] = parsed.args;
            await mikrotikSvc.addHotspotUser({ name: user, password: pass, profile });
            await reply(`✅ Hotspot User *${user}* berhasil ditambahkan.`);
          } catch (e) {
            await reply('❌ Gagal tambah Hotspot: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'vcr') {
          try {
            const [code, profile] = parsed.args;
            const now = getCurrentDateInTimezone();
            const dateStr = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
            const comment = `vc ${code} ${dateStr}`;

            await mikrotikSvc.addHotspotUser({
              name: code,
              password: code,
              profile: profile,
              comment: comment
            });

            await reply(`✅ Voucher Hotspot *${code}* berhasil dibuat.\n\n👤 User: *${code}*\n🔑 Pass: *${code}*\n🏷️ Profile: *${profile}*\n📝 Comment: *${comment}*`);
          } catch (e) {
            await reply('❌ Gagal buat voucher: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'delhotspot') {
          try {
            const [user] = parsed.args;
            const users = await mikrotikSvc.getHotspotUsers();
            const found = users.find(u => u.name === user);
            if (!found) return await reply(`❌ User Hotspot *${user}* tidak ditemukan.`);
            await mikrotikSvc.deleteHotspotUser(found['.id'] || found.id);
            await mikrotikSvc.kickHotspotUser(user);
            await reply(`✅ Hotspot User *${user}* berhasil dihapus dan session aktif diputus.`);
          } catch (e) {
            await reply('❌ Gagal hapus Hotspot: ' + e.message);
          }
          continue;
        }

        // Admin Billing Logic
        if (parsed.admin && parsed.cmd === 'ringkasan') {
          const stats = billingSvc.getDashboardStats();
          await reply(formatBillingSummary(stats));
          continue;
        }

        if (parsed.admin && parsed.cmd === 'lunas') {
          try {
            const keyRaw = String(parsed.targetId || '').trim();
            if (!keyRaw) return await reply('❌ Format: `lunas IDTAGIHAN` atau `lunas nama/nohp/pppoe/tag`');

            let targetInvId = null;
            let targetInv = null;
            const isNumeric = /^\d+$/.test(keyRaw);
            if (isNumeric) {
              targetInvId = Number(keyRaw);
              targetInv = billingSvc.getInvoiceById(targetInvId);
            }

            // If not found by ID, try find customer and their oldest unpaid invoice
            if (!targetInv) {
              let cust =
                (isNumeric ? customerSvc.getCustomerById(Number(keyRaw)) : null) ||
                customerSvc.findCustomerByAny(keyRaw);

              if (!cust) {
                const candidates = customerSvc.getAllCustomers(keyRaw) || [];
                const unique = Array.from(new Map(candidates.map(c => [c.id, c])).values());
                if (unique.length === 1) {
                  cust = customerSvc.getCustomerById(unique[0].id);
                } else if (unique.length > 1) {
                  const top = unique.slice(0, 5).map(c =>
                    `- ID:${c.id} • ${c.name || '-'} • ${c.phone || '-'} • PPPoE:${c.pppoe_username || '-'}`
                  ).join('\n');
                  return await reply(`⚠️ Nama/ID tidak spesifik. Ditemukan ${unique.length} pelanggan:\n\n${top}\n\nKirim ulang: \`lunas IDPELANGGAN\` atau \`lunas NOHP/PPPOE/TAG\``);
                }
              }

              if (cust) {
                const unpaid = billingSvc.getUnpaidInvoicesByCustomerId(cust.id);
                if (unpaid && unpaid.length > 0) {
                  targetInv = unpaid[0];
                  targetInvId = targetInv.id;
                } else {
                  return await reply(`✅ Pelanggan *${cust.name}* tidak memiliki tagihan menunggak.`);
                }
              }
            }

            if (!targetInv) return await reply(`❌ Tagihan atau Pelanggan *${keyRaw}* tidak ditemukan.`);
            if (targetInvId != null) {
              const enriched = billingSvc.getInvoiceById(targetInvId);
              if (enriched) targetInv = enriched;
            }
            if (targetInv && targetInv.status === 'paid') {
              return await reply(`✅ Invoice *#${targetInv.id}* sudah berstatus LUNAS.`);
            }

            billingSvc.markAsPaid(targetInvId, 'WA Bot Admin', 'Paid via WhatsApp Command');

            const customer = customerSvc.getCustomerById(targetInv.customer_id);
            const formatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 });
            const customerName = String(targetInv.customer_name || customer?.name || targetInv.customer_name || '-');
            const notifyTag = customer?.genieacs_tag || customer?.pppoe_username || customer?.phone || targetInv.customer_phone || targetInv.genieacs_tag || '';
            if (customer && customer.status === 'suspended') {
              const freshCustomer = customerSvc.getAllCustomers().find(c => c.id === targetInv.customer_id);
              const unpaidCount = freshCustomer && Number.isFinite(Number(freshCustomer.unpaid_count)) ? Number(freshCustomer.unpaid_count) : 1;
              if (unpaidCount === 0) {
                await customerSvc.activateCustomer(targetInv.customer_id);
                const ok = await notifyCustomer(
                  sock,
                  lidStore,
                  notifyTag,
                  waWrap(
                    '✅ *PEMBAYARAN BERHASIL*',
                    `Invoice *#${targetInvId}* sudah *LUNAS*.\n` +
                      `👤 *Nama:* ${customerName}\n` +
                      `📅 *Periode:* ${targetInv.period_month}/${targetInv.period_year}\n` +
                      `💰 *Total:* ${formatter.format(Number(targetInv.amount || 0))}\n\n` +
                      `🟢 Layanan internet Anda sudah aktif kembali.\n\n` +
                      `Terima kasih.`
                  )
                );
                await reply(`✅ Invoice *#${targetInvId}* LUNAS. Pelanggan *${customerName}* otomatis diaktifkan kembali.\n📩 Notif pelanggan: ${ok ? 'terkirim' : 'gagal'}`);
              } else {
                const ok = await notifyCustomer(
                  sock,
                  lidStore,
                  notifyTag,
                  waWrap(
                    '✅ *PEMBAYARAN BERHASIL*',
                    `Invoice *#${targetInvId}* sudah *LUNAS*.\n` +
                      `👤 *Nama:* ${customerName}\n` +
                      `📅 *Periode:* ${targetInv.period_month}/${targetInv.period_year}\n` +
                      `💰 *Total:* ${formatter.format(Number(targetInv.amount || 0))}\n\n` +
                      `⚠️ Masih ada ${unpaidCount} tagihan lain yang belum dibayar.\n\n` +
                      `Terima kasih.`
                  )
                );
                await reply(`✅ Invoice *#${targetInvId}* LUNAS. (Masih ada ${unpaidCount} tagihan lain, isolir tetap aktif)\n📩 Notif pelanggan: ${ok ? 'terkirim' : 'gagal'}`);
              }
            } else {
              const ok = await notifyCustomer(
                sock,
                lidStore,
                notifyTag,
                waWrap(
                  '✅ *PEMBAYARAN BERHASIL*',
                  `Invoice *#${targetInvId}* sudah *LUNAS*.\n` +
                    `👤 *Nama:* ${customerName}\n` +
                    `📅 *Periode:* ${targetInv.period_month}/${targetInv.period_year}\n` +
                    `💰 *Total:* ${formatter.format(Number(targetInv.amount || 0))}\n\n` +
                    `Terima kasih.`
                )
              );
              await reply(`✅ Invoice *#${targetInvId}* (a.n ${customerName}) berhasil ditandai LUNAS.\n📩 Notif pelanggan: ${ok ? 'terkirim' : 'gagal'}`);
            }
          } catch (e) {
            await reply('❌ Gagal update status: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'isolir') {
          try {
            const cust = customerSvc.findCustomerByAny(parsed.targetId);
            if (!cust) return await reply(`❌ Pelanggan *${parsed.targetId}* tidak ditemukan.`);
            await customerSvc.suspendCustomer(cust.id);
            await reply(`✅ Pelanggan *${cust.name}* (ID: ${cust.id}) berhasil di-isolir.`);
          } catch (e) {
            await reply('❌ Gagal isolir: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'buka') {
          try {
            const cust = customerSvc.findCustomerByAny(parsed.targetId);
            if (!cust) return await reply(`❌ Pelanggan *${parsed.targetId}* tidak ditemukan.`);
            await customerSvc.activateCustomer(cust.id);
            await reply(`✅ Pelanggan *${cust.name}* (ID: ${cust.id}) berhasil diaktifkan kembali.`);
          } catch (e) {
            await reply('❌ Gagal buka isolir: ' + e.message);
          }
          continue;
        }

        if (parsed.admin && parsed.cmd === 'generate') {
          try {
            const count = billingSvc.generateMonthlyInvoices(parseInt(parsed.month), parseInt(parsed.year));
            await reply(`✅ Berhasil generate *${count}* tagihan untuk periode ${parsed.month}/${parsed.year}.`);
          } catch (e) {
            await reply('❌ Gagal generate: ' + e.message);
          }
          continue;
        }



        if (parsed.admin && parsed.cmd === 'topupagent') {
          if (!isAdmin) {
            await reply('❌ Akses ditolak. Perintah ini khusus admin.');
            continue;
          }
          try {
            const agentKeyRaw = String(parsed.agentKey || '').trim();
            const amount = Number(String(parsed.amount || '').replace(/[^\d]/g, '')) || 0;
            if (!agentKeyRaw) throw new Error('Agent username/id tidak valid');
            if (!amount) throw new Error('Nominal tidak valid');

            const normalizeDigits = (v) => {
              let d = String(v || '').replace(/\D/g, '');
              if (!d) return '';
              if (d.startsWith('0')) d = '62' + d.slice(1);
              return d;
            };

            const agentKey = agentKeyRaw.startsWith('@') ? agentKeyRaw.slice(1) : agentKeyRaw;
            const agentKeyLc = agentKey.toLowerCase();
            const agentDigits = normalizeDigits(agentKey);

            const agents = agentSvc.getAllAgents();
            const candidates = [];

            const byId = /^\d+$/.test(agentKey) ? agents.find(a => Number(a?.id) === Number(agentKey)) : null;
            if (byId) candidates.push(byId);

            const byUsername = agents.find(a => String(a?.username || '').toLowerCase() === agentKeyLc) || null;
            if (byUsername) candidates.push(byUsername);

            if (agentDigits) {
              const byPhone = agents.find(a => normalizeDigits(a?.phone || '') === agentDigits) || null;
              if (byPhone) candidates.push(byPhone);
            }

            const byNameExact = agents.find(a => String(a?.name || '').trim().toLowerCase() === agentKeyLc) || null;
            if (byNameExact) candidates.push(byNameExact);

            let agent = candidates.length > 0 ? candidates[0] : null;
            if (!agent) {
              const byNameContains = agents.filter(a => String(a?.name || '').trim().toLowerCase().includes(agentKeyLc));
              if (byNameContains.length === 1) agent = byNameContains[0];
              if (!agent && byNameContains.length > 1) {
                const list = byNameContains.slice(0, 8).map(a => `- ${a.name} (@${a.username}) [ID:${a.id}]`).join('\n');
                throw new Error(`Nama agent lebih dari satu. Gunakan username/ID/nohp.\n\n${list}`);
              }
            }
            if (!agent) throw new Error('Agent tidak ditemukan');

            const phone = getPhoneFromKey(m.key);
            const actorName = phone ? `Admin WA (${phone})` : 'Admin WA';
            const note = String(parsed.note || '').trim() || 'Transfer saldo via WhatsApp';
            const r = agentSvc.topupAgent(agent.id, amount, note, actorName);
            await reply(
              `✅ *TOPUP AGENT BERHASIL*\n\n` +
              `👤 Agent: *${agent.name}* (@${agent.username})\n` +
              `💸 Nominal: Rp ${Number(amount || 0).toLocaleString('id-ID')}\n` +
              `💳 Saldo: Rp ${Number(r.before || 0).toLocaleString('id-ID')} ➜ Rp ${Number(r.after || 0).toLocaleString('id-ID')}\n` +
              `📝 Catatan: ${note}`
            );
          } catch (e) {
            await reply('❌ Gagal topup agent: ' + e.message);
          }
          continue;
        }



        if (parsed.admin && parsed.targetTag) {
          if (!isAdmin) {
            await reply('❌ Akses ditolak. Perintah ini khusus admin.');
            continue;
          }
          const targetTag = await resolveTargetTagForAdmin(parsed.targetTag);
          const targetDevice = await customerDevice.resolveDeviceToken(targetTag);
          if (!targetDevice) {
            await reply(`❌ Target *${parsed.targetTag}* tidak ditemukan di GenieACS.`);
            continue;
          }
          if (parsed.cmd === 'info') {
            const data = await customerDevice.getCustomerDeviceData(targetTag);
            await reply(formatInfo(data));
            continue;
          }
          if (parsed.cmd === 'cekterhubung') {
            const data = await customerDevice.getCustomerDeviceData(targetTag);
            await reply(formatCekTerhubung(data));
            continue;
          }
          if (parsed.cmd === 'gantissid') {
            if (!parsed.rest) {
              await reply('❌ Format salah. Gunakan: \`gantissid TAG namaSSID\`');
              continue;
            }
            const ok = await customerDevice.updateSSID(targetTag, parsed.rest);
            if (ok) {
              await reply(`✅ SSID untuk *${targetTag}* berhasil diubah menjadi:\n\n📶 *${parsed.rest}*`);
              // Kirim notifikasi ke pelanggan
              const now = getNowLocal();
              const cust = customerSvc.findCustomerByAny(targetTag);
              const custName = cust?.name ? `👤 *Pelanggan:* ${cust.name}\n` : '';
              const notifMsg =
                `📶 *PERUBAHAN SSID WIFI*\n\n` +
                custName +
                `🏷️ *Tag/ID:* ${targetTag}\n` +
                `🕒 *Waktu:* ${now}\n\n` +
                `SSID WiFi Anda sudah diperbarui oleh Admin menjadi:\n` +
                `📡 *${parsed.rest}*\n\n` +
                `Jika perangkat belum tersambung, silakan pilih SSID baru di HP/laptop Anda.\n` +
                `⚠️ Jangan bagikan info ini ke orang lain.`;
              const notifSent = await notifyCustomer(sock, lidStore, targetTag, notifMsg);
              if (notifSent) {
                await reply(`📤 Notifikasi terkirim ke pelanggan *${targetTag}*`);
              } else {
                await reply(`⚠️ Tidak dapat mengirim notifikasi ke pelanggan *${targetTag}* (nomor belum terdaftar)`);
              }
            } else {
              await reply('❌ Gagal mengubah SSID.');
            }
            continue;
          }
          if (parsed.cmd === 'gantisandi') {
            if (!parsed.rest || parsed.rest.length < 8) {
              await reply('❌ Sandi minimal 8 karakter.');
              continue;
            }
            const ok = await customerDevice.updatePassword(targetTag, parsed.rest);
            if (ok) {
              await reply('✅ Password WiFi berhasil diubah.');
              // Kirim notifikasi ke pelanggan
              const now = getNowLocal();
              const cust = customerSvc.findCustomerByAny(targetTag);
              const custName = cust?.name ? `👤 *Pelanggan:* ${cust.name}\n` : '';
              const notifMsg =
                `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
                custName +
                `🏷️ *Tag/ID:* ${targetTag}\n` +
                `🕒 *Waktu:* ${now}\n\n` +
                `Password WiFi Anda sudah diperbarui oleh Admin menjadi:\n` +
                `🔐 *${parsed.rest}*\n\n` +
                `Silakan gunakan password baru untuk terhubung.\n` +
                `⚠️ Jangan bagikan password ini ke orang lain.`;
              const notifSent = await notifyCustomer(sock, lidStore, targetTag, notifMsg);
              if (notifSent) {
                await reply(`📤 Notifikasi terkirim ke pelanggan *${targetTag}*`);
              } else {
                await reply(`⚠️ Tidak dapat mengirim notifikasi ke pelanggan *${targetTag}* (nomor belum terdaftar)`);
              }
            } else {
              await reply('❌ Gagal mengubah password.');
            }
            continue;
          }
          if (parsed.cmd === 'reboot') {
            const r = await customerDevice.requestReboot(targetTag);
            await reply(`🔄 *${targetTag}*\n\n${r.message}`);
            continue;
          }
        }

        if (parsed.cmd === 'daftar') {
          if (!parsed.rest) {
            await reply(
              '❌ *Format Salah*\n\n' +
              'Untuk menautkan akun WhatsApp ini, ketik:\n' +
              '`daftar NOMOR_ATAU_TAG`\n\n' +
              'Contoh Admin: `daftar 085179966227`\n' +
              'Contoh Pelanggan: `daftar 081234567890` (atau username PPPoE)'
            );
            continue;
          }

          const rawTarget = String(parsed.rest || '').trim();
          const cleanDigits = rawTarget.replace(/\D/g, '');
          const nk = normalizeKey(m.key);
          const adminSet = loadWhatsappAdminSet();

          // 1. Cek apakah target adalah Nomor Admin
          const isTargetAdmin = cleanDigits.length >= 8 && Array.from(customerDevice.expandTagCandidates(cleanDigits)).some(c => adminSet.has(c));
          if (isTargetAdmin) {
            lidStore.set(remote, cleanDigits);
            if (nk.senderLid) lidStore.set(nk.senderLid, cleanDigits);
            if (nk.senderPn) lidStore.set(nk.senderPn, cleanDigits);
            await reply(
              `✅ *Pendaftaran Admin Berhasil!*\n\n` +
              `Akun WhatsApp ini telah ditautkan sebagai *Admin (${cleanDigits})*.\n\n` +
              `Silakan ketik *adminmenu* untuk melihat seluruh menu pengelolaan.`
            );
            continue;
          }

          // 2. Cek apakah target adalah Pelanggan di Billing Database
          const cust = customerSvc.findCustomerByAny(rawTarget);
          if (cust) {
            const tagKey = cust.genieacs_tag || cust.pppoe_username || cust.phone || rawTarget;
            lidStore.set(remote, tagKey);
            if (nk.senderLid) lidStore.set(nk.senderLid, tagKey);
            if (nk.senderPn) lidStore.set(nk.senderPn, tagKey);
            await reply(`✅ *Pendaftaran Berhasil!*\n\nNomor WA Anda telah diikat ke akun pelanggan:\n👤 *${cust.name}* (Tag: ${tagKey})\n\nKetik *menu* untuk melihat opsi layanan.`);
            continue;
          }

          // 3. Cek apakah target adalah Perangkat di GenieACS / ACS
          const dev = await customerDevice.resolveDeviceToken(rawTarget);
          if (dev) {
            const tagKey = rawTarget;
            lidStore.set(remote, tagKey);
            if (nk.senderLid) lidStore.set(nk.senderLid, tagKey);
            if (nk.senderPn) lidStore.set(nk.senderPn, tagKey);
            await reply(`✅ *Pendaftaran Berhasil!*\n\nNomor WA Anda telah diikat ke perangkat ONT:\n📍 *${tagKey}*\n\nKetik *menu* untuk melihat opsi layanan.`);
            continue;
          }

          await reply('❌ Nomor HP atau Tag tidak ditemukan di daftar Admin, Billing Pelanggan, ataupun GenieACS. Periksa kembali nomor yang Anda masukkan.');
          continue;
        }

        const ctx = await resolveCustomerContext(m.key, lidStore);
        if (!ctx) {
          await reply(
            '❌ Nomor/tag Anda belum dikenali (sering terjadi jika WA memakai @lid).\n\n' +
            'Kirim sekali:\n\`daftar NOMORATAUTAG\`\n(sama persis dengan tag di GenieACS), lalu ulangi perintah.'
          );
          continue;
        }

        if (parsed.cmd === 'cektagihan') {
          const invoices = billingSvc.getInvoicesByAny(ctx.billingKey);
          await reply(formatCustomerInvoices(invoices, ctx.billingKey));
          continue;
        }

        if (parsed.cmd === 'info') {
          const data = await customerDevice.getCustomerDeviceData(ctx.deviceKey);
          await reply(formatInfo(data));
          continue;
        }

        if (parsed.cmd === 'cekterhubung') {
          const data = await customerDevice.getCustomerDeviceData(ctx.deviceKey);
          await reply(formatCekTerhubung(data));
          continue;
        }

        if (parsed.cmd === 'gantissid') {
          if (!parsed.rest) {
            await reply('❌ Format salah. Gunakan:\n\n\`gantissid NamaWiFiBaru\`');
            continue;
          }
          const ok = await customerDevice.updateSSID(ctx.deviceKey, parsed.rest);
          if (ok) {
            await reply(`✅ SSID berhasil diubah menjadi:\n\n📶 *${parsed.rest}*`);
            // Kirim notifikasi konfirmasi ke pelanggan via WA
            try {
              const cust = customerSvc.findCustomerByAny(ctx.billingKey || ctx.deviceKey);
              if (cust && cust.phone) {
                const now = getNowLocal();
                const notifMsg =
                  `📶 *PERUBAHAN SSID WIFI*\n\n` +
                  `👤 *Pelanggan:* ${cust.name}\n` +
                  `🕒 *Waktu:* ${now}\n\n` +
                  `SSID WiFi Anda sudah diperbarui menjadi:\n` +
                  `📡 *${parsed.rest}*\n\n` +
                  `Silakan pilih SSID baru di perangkat Anda untuk terhubung.\n` +
                  `⚠️ Jangan bagikan info ini ke orang lain.`;
                await notifyCustomer(sock, lidStore, ctx.deviceKey, notifMsg);
              }
            } catch (e) { /* ignore notification errors */ }
          } else {
            await reply('❌ Gagal mengubah SSID. Coba lagi atau hubungi admin.');
          }
          continue;
        }

        if (parsed.cmd === 'gantisandi') {
          if (!parsed.rest || parsed.rest.length < 8) {
            await reply('❌ Format salah. Gunakan:\n\n\`gantisandi sandibarumin8huruf\`\n\nSandi minimal 8 karakter.');
            continue;
          }
          const ok = await customerDevice.updatePassword(ctx.deviceKey, parsed.rest);
          if (ok) {
            await reply('✅ Password WiFi berhasil diubah.');
            // Kirim notifikasi konfirmasi ke pelanggan via WA
            try {
              const cust = customerSvc.findCustomerByAny(ctx.billingKey || ctx.deviceKey);
              if (cust && cust.phone) {
                const now = getNowLocal();
                const notifMsg =
                  `🔑 *PERUBAHAN PASSWORD WIFI*\n\n` +
                  `👤 *Pelanggan:* ${cust.name}\n` +
                  `🕒 *Waktu:* ${now}\n\n` +
                  `Password WiFi Anda sudah diperbarui menjadi:\n` +
                  `🔐 *${parsed.rest}*\n\n` +
                  `Silakan gunakan password baru untuk terhubung.\n` +
                  `⚠️ Jangan bagikan password ini ke orang lain.`;
                await notifyCustomer(sock, lidStore, ctx.deviceKey, notifMsg);
              }
            } catch (e) { /* ignore notification errors */ }
          } else {
            await reply('❌ Gagal mengubah password.');
          }
          continue;
        }

        if (parsed.cmd === 'reboot') {
          const r = await customerDevice.requestReboot(ctx.deviceKey);
          await reply(`🔄 *Reboot ONU*\n\n${r.message}`);
        }
      } catch (e) {
        logger.error('WhatsApp message handler:', e.message || e);
      }
    }
  });
}
