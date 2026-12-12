import { ALL_INITIAL_GAMES, INITIAL_PRODUCTS } from '../data/initialGames';
import { Game, POSSaleRecord, SiteSettings, DailyReportRow, ExpenseItem, ReportCategory, ReportVersionSnapshot, ReportSavingsConfig, MonthlyTransferEntry, UserAccount, UserAccountsConfig, UserRole, AdminAuth, SteamOnlineAutoSyncConfig, SteamOnlineSyncSource } from '../types/game';
import { collection, doc, setDoc, deleteDoc, onSnapshot, getDoc, getDocs, query, orderBy, writeBatch } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import { extractSteamAppId, fetchSteamOnlineFeed, fetchSteamPricesBatch } from './steamService';

// Helper to recursively remove undefined fields and convert NaN to 0 because Firestore rejects them
function cleanFirestoreValue(value: any): any {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'number') return isNaN(value) ? 0 : value;
  if (Array.isArray(value)) {
    return value
      .map((item) => cleanFirestoreValue(item))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const cleanedObj: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanedVal = cleanFirestoreValue(v);
      if (cleanedVal !== undefined) {
        cleanedObj[k] = cleanedVal;
      }
    }
    return cleanedObj;
  }
  return value;
}

function cleanFirestoreDoc<T extends Record<string, any>>(obj: T): Record<string, any> {
  return cleanFirestoreValue(obj) as Record<string, any>;
}

// Compute UTF-8 byte length accurately (Firestore rules string.size() measures UTF-8 bytes)
function getUtf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  return unescape(encodeURIComponent(str)).length;
}

function truncateUtf8(str: string, maxBytes: number): string {
  if (!str) return '';
  if (getUtf8ByteLength(str) <= maxBytes) return str;
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const chBytes = getUtf8ByteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

// Guarantees every Game write satisfies firestore.rules (isValidGame) & stays under Firestore 1 MiB document limit
function prepareGameForFirestore(game: Game): Record<string, any> {
  const safeName = truncateUtf8((game.name || 'Untitled Game').trim(), 290) || 'Untitled Game';
  const safeTag = truncateUtf8((game.tag || 'Steam Offline').trim(), 96) || 'Steam Offline';
  const safeGenre = truncateUtf8((game.genre || 'General').trim(), 96) || 'General';
  const safeImg =
    (game.img || '').trim() || 'https://placehold.co/600x800/131b2e/ffffff?text=Game';

  const cleaned = cleanFirestoreDoc({
    ...game,
    id: sanitizeFirestoreId(game.id),
    name: safeName,
    tag: safeTag,
    genre: safeGenre,
    img: safeImg,
  });

  if (getUtf8ByteLength(safeImg) > 950_000) {
    throw new Error('Image is too large (>950KB) for cloud sync. Please upload a smaller or compressed image.');
  }

  let byteSize = getUtf8ByteLength(JSON.stringify(cleaned));
  if (byteSize > 950_000 && cleaned.steamSpec) {
    delete cleaned.steamSpec;
    byteSize = getUtf8ByteLength(JSON.stringify(cleaned));
  }
  if (byteSize > 980_000) {
    throw new Error('Product data exceeds Firestore 1MB limit. Please shorten description or use a smaller image.');
  }

  return cleaned;
}

// Guarantees all IDs strictly match Firestore rules regex '^[a-zA-Z0-9_\-]+$' and length <= 120
function sanitizeFirestoreId(id?: string): string {
  if (!id) return `id_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const clean = id.trim().replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 120);
  return clean || `id_${Date.now()}`;
}

// Atomic batch writes in chunks of up to 400 (Firestore max limit is 500)
async function atomicBatchSet(collName: string, items: Array<{ id: string; data: Record<string, any> }>): Promise<void> {
  if (items.length === 0) return;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach(({ id, data }) => {
      const sanitizedId = sanitizeFirestoreId(id);
      batch.set(doc(db, collName, sanitizedId), cleanFirestoreDoc(data));
    });
    await batch.commit();
  }
}

// Atomic batch deletes in chunks of up to 400
async function atomicBatchDelete(collName: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach((id) => {
      const sanitizedId = sanitizeFirestoreId(id);
      batch.delete(doc(db, collName, sanitizedId));
    });
    await batch.commit();
  }
}

// Mutex flags & pending op trackers to prevent race conditions when Firestore emits snapshots during uploads
let isBatchWritingReportRows = false;
let isBatchWritingGames = false;
let isBatchWritingExpenses = false;
let hasReceivedCloudGamesSnapshot = false;

const STORAGE_KEY_PENDING_GAME_OPS = 'kanigame_pending_game_ops_v1';

interface PendingGameOp {
  type: 'upsert' | 'delete';
  id: string;
  game?: Game;
  updatedAt: number;
}

const syncErrorListeners = new Set<(message: string) => void>();
function emitSyncError(message: string) {
  syncErrorListeners.forEach((cb) => {
    try {
      cb(message);
    } catch {}
  });
}

function isPermanentFirestoreWriteError(err: unknown): boolean {
  const code = (err as any)?.code ? String((err as any).code).toLowerCase() : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    code.includes('permission-denied') ||
    code.includes('invalid-argument') ||
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('exceeds') ||
    msg.includes('maximum') ||
    msg.includes('too large') ||
    msg.includes('invalid data')
  );
}

function readPendingGameOps(): Record<string, PendingGameOp> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PENDING_GAME_OPS);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}

function writePendingGameOps(ops: Record<string, PendingGameOp>): void {
  try {
    if (Object.keys(ops).length === 0) {
      localStorage.removeItem(STORAGE_KEY_PENDING_GAME_OPS);
    } else {
      localStorage.setItem(STORAGE_KEY_PENDING_GAME_OPS, JSON.stringify(ops));
    }
  } catch {}
}

const STORAGE_KEY_GAMES = 'kanigame_catalog_v1';
const STORAGE_KEY_SETTINGS = 'kanigame_settings_v1';
const STORAGE_KEY_AUTH = 'kanigame_admin_auth_v1';
const STORAGE_KEY_CREDENTIALS = 'kanigame_admin_credentials_v1';
const STORAGE_KEY_USER_ACCOUNTS = 'kanigame_user_accounts_v2';
const STORAGE_KEY_POS_SALES = 'kanigame_pos_sales_v1';
const STORAGE_KEY_REPORT_ROWS = 'kanigame_report_rows_v2';
const STORAGE_KEY_REPORT_INITIALIZED = 'kanigame_report_initialized_v2';
const STORAGE_KEY_EXPENSES = 'kanigame_expenses_v2';
const STORAGE_KEY_EXPENSES_INITIALIZED = 'kanigame_expenses_initialized_v2';
const STORAGE_KEY_VERSION_HISTORY = 'kanigame_version_history_v1';
const STORAGE_KEY_REPORT_SAVINGS = 'kanigame_report_savings_v1';
const STORAGE_KEY_STEAM_ONLINE_SYNC = 'kanigame_steam_online_sync_v1';

export const DEFAULT_STEAM_ONLINE_SYNC_CONFIG: SteamOnlineAutoSyncConfig = {
  enabled: true,
  source: 'popular_new_online',
  intervalHours: 1,
  maxGamesPerSync: 30,
  discountPercent: 0,
  deletedAppIds: [],
  lastSyncAt: 0,
  lastSyncedCount: 0,
  lastSyncStatus: 'idle',
  lastSyncMessage: '',
};

export function normalizeSteamOnlineSyncConfig(raw?: any): SteamOnlineAutoSyncConfig {
  const source: SteamOnlineSyncSource =
    raw?.source === 'new_releases_online' || raw?.source === 'top_sellers_online'
      ? raw.source
      : 'popular_new_online';
  const intervalHours =
    typeof raw?.intervalHours === 'number' && Number.isFinite(raw.intervalHours) && raw.intervalHours >= 1
      ? Math.min(168, Math.round(raw.intervalHours))
      : DEFAULT_STEAM_ONLINE_SYNC_CONFIG.intervalHours;
  const maxGamesPerSync =
    typeof raw?.maxGamesPerSync === 'number' && Number.isFinite(raw.maxGamesPerSync) && raw.maxGamesPerSync >= 1
      ? Math.min(50, Math.round(raw.maxGamesPerSync))
      : DEFAULT_STEAM_ONLINE_SYNC_CONFIG.maxGamesPerSync;
  const defaultPriceUsd =
    typeof raw?.defaultPriceUsd === 'number' && Number.isFinite(raw.defaultPriceUsd) && raw.defaultPriceUsd >= 0
      ? raw.defaultPriceUsd
      : undefined;
  const discountPercent =
    typeof raw?.discountPercent === 'number' && Number.isFinite(raw.discountPercent)
      ? Math.max(0, Math.min(95, Math.round(raw.discountPercent)))
      : 0;
  const deletedAppIds: number[] = Array.isArray(raw?.deletedAppIds)
    ? Array.from(
        new Set<number>(
          raw.deletedAppIds
            .map((id: unknown) => Number(id))
            .filter((id: number) => Number.isFinite(id) && id > 0)
        )
      ).slice(-500)
    : [];

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
    source,
    intervalHours,
    maxGamesPerSync,
    defaultPriceUsd,
    discountPercent,
    deletedAppIds,
    lastSyncAt: typeof raw?.lastSyncAt === 'number' && Number.isFinite(raw.lastSyncAt) ? raw.lastSyncAt : 0,
    lastSyncedCount:
      typeof raw?.lastSyncedCount === 'number' && Number.isFinite(raw.lastSyncedCount)
        ? raw.lastSyncedCount
        : 0,
    lastSyncStatus:
      raw?.lastSyncStatus === 'syncing' ||
      raw?.lastSyncStatus === 'success' ||
      raw?.lastSyncStatus === 'error'
        ? raw.lastSyncStatus
        : 'idle',
    lastSyncMessage: typeof raw?.lastSyncMessage === 'string' ? raw.lastSyncMessage : '',
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

let inFlightSteamOnlineSync: Promise<{
  skipped?: boolean;
  addedCount: number;
  addedGames: Game[];
  feedGames?: Array<{
    appId: number;
    name: string;
    genre: string;
    img: string;
    steamPriceUsd: number;
    releaseDate?: string;
    steamUrl?: string;
    status: 'added' | 'exists' | 'skipped';
  }>;
  config: SteamOnlineAutoSyncConfig;
  error?: string;
}> | null = null;

export const DEFAULT_BASE_SAVINGS_MONTH = '2026-11';
export const DEFAULT_LEGACY_REPORT_MONTH = '2026-11';

export const DEFAULT_REPORT_SAVINGS: ReportSavingsConfig = {
  transferToSave: 0,
  transferToSaveD: 0,
  prevSave: 5565,
  prevSaveD: 1435,
  baseMonthKey: DEFAULT_BASE_SAVINGS_MONTH,
  monthlyTransfers: {},
};

export function getReportMonthKey(year: number, monthIndexZeroBased: number): string {
  const m = Math.max(0, Math.min(11, monthIndexZeroBased)) + 1;
  return `${year}-${String(m).padStart(2, '0')}`;
}

export function getReportMonthKeyFromDateObj(dateObj: Date = new Date()): string {
  return getReportMonthKey(dateObj.getFullYear(), dateObj.getMonth());
}

export function parseReportDateToMonthKey(
  dateStr?: string,
  fallbackMonthKey: string = DEFAULT_LEGACY_REPORT_MONTH
): string {
  if (!dateStr || typeof dateStr !== 'string') return fallbackMonthKey;
  const trimmed = dateStr.trim();
  if (!trimmed) return fallbackMonthKey;

  const monthNamesLower = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const namedMatch = trimmed.match(/^\d{1,2}[-\s/.]([a-zA-Z]{3,})[-\s/.](\d{2,4})$/);
  if (namedMatch) {
    const mIdx = monthNamesLower.indexOf(namedMatch[1].slice(0, 3).toLowerCase());
    if (mIdx >= 0) {
      const rawYear = parseInt(namedMatch[2], 10);
      const year = rawYear < 100 ? 2000 + rawYear : rawYear;
      return getReportMonthKey(year, mIdx);
    }
  }

  const isoMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    if (m >= 1 && m <= 12) {
      return getReportMonthKey(year, m - 1);
    }
  }

  const slashMatch = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (slashMatch) {
    const p1 = parseInt(slashMatch[1], 10);
    const p2 = parseInt(slashMatch[2], 10);
    const rawYear = parseInt(slashMatch[3], 10);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (p2 >= 1 && p2 <= 12) {
      return getReportMonthKey(year, p2 - 1);
    }
    if (p1 >= 1 && p1 <= 12) {
      return getReportMonthKey(year, p1 - 1);
    }
  }

  if (/[a-zA-Z]{3}/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      return getReportMonthKey(parsed.getFullYear(), parsed.getMonth());
    }
  }

  return fallbackMonthKey;
}

export function getReportRowMonthKey(
  row: Pick<DailyReportRow, 'monthKey' | 'date'>,
  fallbackMonthKey: string = DEFAULT_LEGACY_REPORT_MONTH
): string {
  if (typeof row?.monthKey === 'string' && /^\d{4}-\d{2}$/.test(row.monthKey)) {
    return row.monthKey;
  }
  return parseReportDateToMonthKey(row?.date, fallbackMonthKey);
}

export function getExpenseMonthKey(
  expense: Pick<ExpenseItem, 'monthKey'>,
  fallbackMonthKey: string = DEFAULT_LEGACY_REPORT_MONTH
): string {
  if (typeof expense?.monthKey === 'string' && /^\d{4}-\d{2}$/.test(expense.monthKey)) {
    return expense.monthKey;
  }
  return fallbackMonthKey;
}

export function normalizeReportSavings(raw?: any): ReportSavingsConfig {
  const rawBaseKey =
    typeof raw?.baseMonthKey === 'string' && /^\d{4}-\d{2}$/.test(raw.baseMonthKey)
      ? raw.baseMonthKey
      : DEFAULT_BASE_SAVINGS_MONTH;
  // Anchor baseMonthKey to 2026-11 so prior month transfers (Nov U10/U11) always carry forward to Dec & next months
  const baseMonthKey = rawBaseKey === '2026-12' ? DEFAULT_BASE_SAVINGS_MONTH : rawBaseKey;

  const prevSave =
    typeof raw?.prevSave === 'number' && !isNaN(raw.prevSave)
      ? raw.prevSave
      : DEFAULT_REPORT_SAVINGS.prevSave;
  const prevSaveD =
    typeof raw?.prevSaveD === 'number' && !isNaN(raw.prevSaveD)
      ? raw.prevSaveD
      : DEFAULT_REPORT_SAVINGS.prevSaveD;

  const transferToSave =
    typeof raw?.transferToSave === 'number' && !isNaN(raw.transferToSave)
      ? raw.transferToSave
      : 0;
  const transferToSaveD =
    typeof raw?.transferToSaveD === 'number' && !isNaN(raw.transferToSaveD)
      ? raw.transferToSaveD
      : 0;

  const monthlyTransfers: Record<string, MonthlyTransferEntry> = {};
  if (raw?.monthlyTransfers && typeof raw.monthlyTransfers === 'object') {
    for (const [k, v] of Object.entries(raw.monthlyTransfers)) {
      if (/^\d{4}-\d{2}$/.test(k) && v && typeof v === 'object') {
        const entry = v as any;
        monthlyTransfers[k] = {
          transferToSave:
            typeof entry.transferToSave === 'number' && !isNaN(entry.transferToSave)
              ? entry.transferToSave
              : 0,
          transferToSaveD:
            typeof entry.transferToSaveD === 'number' && !isNaN(entry.transferToSaveD)
              ? entry.transferToSaveD
              : 0,
          updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : undefined,
        };
      }
    }
  }

  // Migrate legacy single-month top-level transfers into baseMonthKey if monthlyTransfers is empty
  if (Object.keys(monthlyTransfers).length === 0 && (transferToSave !== 0 || transferToSaveD !== 0)) {
    monthlyTransfers[baseMonthKey] = {
      transferToSave,
      transferToSaveD,
      updatedAt: raw?.updatedAt,
    };
  }

  return {
    transferToSave,
    transferToSaveD,
    prevSave,
    prevSaveD,
    baseMonthKey,
    monthlyTransfers,
    updatedAt: raw?.updatedAt,
  };
}

export function getMonthlySavingsSummary(
  config: ReportSavingsConfig,
  year: number,
  monthIndexZeroBased: number
) {
  const normalized = normalizeReportSavings(config);
  const baseKey = normalized.baseMonthKey || DEFAULT_BASE_SAVINGS_MONTH;
  const targetKey = getReportMonthKey(year, monthIndexZeroBased);
  const map = normalized.monthlyTransfers || {};

  let carrySave = normalized.prevSave;
  let carrySaveD = normalized.prevSaveD;
  let priorTransfersSave = 0;
  let priorTransfersSaveD = 0;

  // Automatically accumulate all prior months from baseKey up to (but not including) targetKey
  for (const [mKey, entry] of Object.entries(map)) {
    if (mKey >= baseKey && mKey < targetKey) {
      const addSave = Number(entry.transferToSave) || 0;
      const addSaveD = Number(entry.transferToSaveD) || 0;
      carrySave += addSave;
      carrySaveD += addSaveD;
      priorTransfersSave += addSave;
      priorTransfersSaveD += addSaveD;
    }
  }

  const currentEntry = map[targetKey];
  const transferToSave = currentEntry ? Number(currentEntry.transferToSave) || 0 : 0;
  const transferToSaveD = currentEntry ? Number(currentEntry.transferToSaveD) || 0 : 0;
  const endingSave = carrySave + transferToSave;
  const endingSaveD = carrySaveD + transferToSaveD;

  return {
    monthKey: targetKey,
    baseMonthKey: baseKey,
    isAutoCarryForward: targetKey > baseKey,
    prevSaveBase: normalized.prevSave,
    prevSaveDBase: normalized.prevSaveD,
    priorTransfersSave,
    priorTransfersSaveD,
    openingSave: carrySave,
    openingSaveD: carrySaveD,
    transferToSave,
    transferToSaveD,
    endingSave,
    endingSaveD,
    totalSavings: endingSave + endingSaveD,
  };
}

export const DEFAULT_SETTINGS: SiteSettings = {
  portalTitle: 'KANI GAME',
  portalSubtitle: 'Ultimate Gaming Portal',
  heroMainTitle: 'KANI GAME',
  heroBadge: 'ជ្រើសរើស Game និងផ្ញើទៅកាន់ Telegram ដោយផ្ទាល់',
  heroTitle: 'SELECT MULTIPLE GAMES & REQUEST VIA TELEGRAM',
  heroDescription: 'សូមចុចប៊ូតុង "ជ្រើសរើស" ឬ Tick លើ Game ដែលអ្នកចង់បាន រួចចុចផ្ញើទៅកាន់ Admin តាមរយៈ Telegram ភ្លាមៗ!',
  heroMediaType: 'photo',
  heroMediaLayout: 'side',
  heroCoverImage: '/assets/aistudio/image_81ca6681.png',
  heroCoverRightImage: '',
  heroCoverVideo: '',
  telegramAdminHandle: '@kanigame168',
  telegramGroupUrl: '',
  facebookUrl: '',
  youtubeUrl: '',
  googleMapUrl: '',
  storeAddress: '',
  storeHours: '',
  telegramNotePlaceholder: 'ឧទាហរណ៍: Sokha - 012 345 678',
  khrExchangeRate: 4100,
  posCashierName: 'Kani Cashier',
  showSteamOfflinePrice: false,
  showProductPrice: false,
};


export const DEFAULT_USER_ACCOUNTS: UserAccountsConfig = {
  admin: {
    id: 'admin',
    role: 'admin',
    username: 'admin',
    passwordHash: 'kanigame168',
    displayName: 'System Admin',
  },
  pos: {
    id: 'pos',
    role: 'pos',
    username: 'pos',
    passwordHash: 'kanipos168',
    displayName: 'POS Cashier',
  },
};

const DEFAULT_ADMIN = DEFAULT_USER_ACCOUNTS.admin;

export function formatReportDate(dateObj: Date = new Date()): string {
  const day = dateObj.getDate();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[dateObj.getMonth()];
  const year = dateObj.getFullYear();
  return `${day}-${month}-${year}`;
}

export const INITIAL_REPORT_ROWS: DailyReportRow[] = [
  { id: 'rep_1', gameName: 'Mount & Blade II: Bannerlord', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_2', gameName: 'WWE 2k26', category: 'Product', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_3', gameName: 'FC26', category: 'Account', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_4', gameName: 'External 500G', category: 'Product', buyIn: 10.0, sellOut: 28.0, profit: 18.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_5', gameName: 'Controller CM619 White', category: 'Product', buyIn: 11.0, sellOut: 20.0, profit: 9.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_6', gameName: 'FC26', category: 'Account', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_7', gameName: 'Call of Duty: Modern Warfare', category: 'Account', buyIn: 0, sellOut: 15.0, profit: 15.0, date: '1-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_8', gameName: 'External 500G', category: 'Product', buyIn: 10.0, sellOut: 28.0, profit: 18.0, date: '2-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_9', gameName: 'Red Dead Redemption 2', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '2-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_10', gameName: 'Cyberpunk 2077', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '2-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_11', gameName: 'Black Myth: Wukong', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '3-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_12', gameName: 'Elden Ring', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '4-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_13', gameName: 'Controller CM619 Black', category: 'Product', buyIn: 11.0, sellOut: 20.0, profit: 9.0, date: '4-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_14', gameName: 'God of War Ragnarok', category: 'Steam offline', buyIn: 0, sellOut: 5.0, profit: 5.0, date: '5-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_15', gameName: 'External 1TB + Games', category: 'Product', buyIn: 18.0, sellOut: 45.0, profit: 27.0, date: '6-Nov-2026', monthKey: '2026-11' },
  { id: 'rep_16', gameName: 'Gaming Headset RGB', category: 'Product', buyIn: 8.0, sellOut: 18.0, profit: 10.0, date: '6-Nov-2026', monthKey: '2026-11' },
];

export const INITIAL_EXPENSES: ExpenseItem[] = [
  { id: 'exp_1', name: 'Bank', price: 0, monthKey: '2026-11' },
  { id: 'exp_2', name: 'MND', price: 0, monthKey: '2026-11' },
  { id: 'exp_3', name: 'EDC + EWP', price: 0, monthKey: '2026-11' },
  { id: 'exp_4', name: 'Nuch', price: 0, monthKey: '2026-11' },
  { id: 'exp_5', name: 'Internet', price: 0, monthKey: '2026-11' },
];

// IndexedDB Dual-Layer Storage Engine for unlimited capacity (prevents QuotaExceededError on Netlify & mobile)
const IDB_NAME = 'kanigame_local_db_v1';
const IDB_STORE = 'app_keyval';

function openIDB(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      resolve(null);
      return;
    }
    try {
      const request = indexedDB.open(IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openIDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function idbSet(key: string, value: any): Promise<void> {
  try {
    const db = await openIDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const req = store.put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
    });
  } catch {
    // Ignore safe errors
  }
}

export function isFreeGameTag(tag?: string): boolean {
  const lower = (tag || '').trim().toLowerCase();
  return lower.includes('free game') || lower === 'free' || lower === 'free games';
}

function getGameCategoryBucket(tag?: string): string {
  const t = (tag || '').trim().toLowerCase();
  if (t.includes('steam online') || t === 'online') return 'steam_online';
  if (t.includes('steam offline') || t === 'steam') return 'steam_offline';
  if (t.includes('product')) return 'product';
  if (isFreeGameTag(tag)) return 'free_game';
  return 'external_free';
}

function getGameDedupeKey(g: Pick<Game, 'name' | 'tag'>): string {
  const normalizedName = (g.name || '')
    .trim()
    .toLowerCase()
    .replace(/[™®©]/g, '')
    .replace(/\s+/g, ' ');
  return `${getGameCategoryBucket(g.tag)}::${normalizedName}`;
}

// In-memory cache for ultra-fast access and memory persistence
let cachedGames: Game[] | null = null;
let cachedUserAccounts: UserAccountsConfig | null = null;
const syncedCodebaseIds = new Set<string>();
const pendingLocalUpdates = new Map<string, { game: Game; expiresAt: number }>();
const pendingLocalDeletes = new Map<string, number>();

function recordPendingUpsert(game: Game): number {
  const id = sanitizeFirestoreId(game.id);
  const now = Date.now();
  pendingLocalDeletes.delete(id);
  pendingLocalUpdates.set(id, { game: { ...game, id }, expiresAt: now + 30000 });
  const ops = readPendingGameOps();
  ops[id] = { type: 'upsert', id, game: { ...game, id }, updatedAt: now };
  writePendingGameOps(ops);
  return now;
}

function recordPendingDelete(rawId: string): number {
  const id = sanitizeFirestoreId(rawId);
  const now = Date.now();
  pendingLocalUpdates.delete(id);
  pendingLocalDeletes.set(id, now + 30000);
  const ops = readPendingGameOps();
  ops[id] = { type: 'delete', id, updatedAt: now };
  writePendingGameOps(ops);
  return now;
}

function resolvePendingOp(rawId: string, opTimestamp: number): void {
  const id = sanitizeFirestoreId(rawId);
  const ops = readPendingGameOps();
  if (ops[id] && ops[id].updatedAt <= opTimestamp) {
    delete ops[id];
    writePendingGameOps(ops);
  }
}

async function syncSingleGameUpsertToFirestore(game: Game, opTimestamp: number): Promise<void> {
  const id = sanitizeFirestoreId(game.id);
  try {
    const payload = prepareGameForFirestore({ ...game, id });
    await setDoc(doc(db, 'games', id), payload);
    resolvePendingOp(id, opTimestamp);
  } catch (err) {
    console.warn('Firestore game upsert warning:', err);
    if (isPermanentFirestoreWriteError(err)) {
      resolvePendingOp(id, opTimestamp);
      pendingLocalUpdates.delete(id);
      const reason = err instanceof Error ? err.message : 'Cloud validation rejected item';
      emitSyncError(`Sync failed for "${game.name}": ${reason}`);
    }
  }
}

async function syncSingleGameDeleteToFirestore(rawId: string, opTimestamp: number): Promise<void> {
  const id = sanitizeFirestoreId(rawId);
  try {
    await deleteDoc(doc(db, 'games', id));
    resolvePendingOp(id, opTimestamp);
  } catch (err) {
    console.warn('Firestore deleteGame warning:', err);
    if (isPermanentFirestoreWriteError(err)) {
      resolvePendingOp(id, opTimestamp);
      pendingLocalDeletes.delete(id);
      emitSyncError(`Could not delete item (${id}) from cloud: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

let isFlushingPendingOps = false;
async function flushPendingGameOps(): Promise<void> {
  if (isFlushingPendingOps) return;
  const ops = readPendingGameOps();
  const entries = Object.values(ops);
  if (entries.length === 0) return;

  isFlushingPendingOps = true;
  try {
    for (const op of entries) {
      if (op.type === 'upsert' && op.game) {
        await syncSingleGameUpsertToFirestore(op.game, op.updatedAt);
      } else if (op.type === 'delete') {
        await syncSingleGameDeleteToFirestore(op.id, op.updatedAt);
      }
    }
  } finally {
    isFlushingPendingOps = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    void flushPendingGameOps();
  });
}

export const StorageService = {
  subscribeToSyncErrors(listener: (message: string) => void): () => void {
    syncErrorListeners.add(listener);
    return () => {
      syncErrorListeners.delete(listener);
    };
  },

  getMissingFromCodebase(existingGames: Game[]): Game[] {
    const existingIds = new Set(existingGames.map((g) => g.id));
    const existingKeys = new Set(existingGames.map((g) => getGameDedupeKey(g)));

    const missingFromCodebase: Game[] = [];
    for (const codeGame of ALL_INITIAL_GAMES) {
      if (!existingIds.has(codeGame.id) && !existingKeys.has(getGameDedupeKey(codeGame))) {
        missingFromCodebase.push(codeGame);
      }
    }
    return missingFromCodebase;
  },

  // Automatically merges latest games added to code (Google AI Studio / GitHub) with locally uploaded items on Netlify
  mergeWithLatestCodebase(existingGames: Game[]): Game[] {
    const missingFromCodebase = this.getMissingFromCodebase(existingGames);

    if (missingFromCodebase.length === 0) {
      return existingGames;
    }

    // Preserve all existing custom uploads and seamlessly append any new games from codebase
    const merged = [...existingGames, ...missingFromCodebase];
    return merged;
  },

  getGames(): Game[] {
    if (cachedGames && cachedGames.length > 0) {
      return cachedGames;
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY_GAMES);
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Smart merge: ensure new games added to the git repository in Google AI are automatically
          // populated for users on Netlify, without losing any products they uploaded on Netlify!
          const merged = this.mergeWithLatestCodebase(parsed);
          cachedGames = merged;
          if (merged.length !== parsed.length) {
            this.saveGames(merged);
          }
          return merged;
        }
      }
    } catch (e) {
      console.error('Failed to load games from localStorage', e);
    }

    // Initialize with default 154+ games
    cachedGames = ALL_INITIAL_GAMES;
    this.saveGames(ALL_INITIAL_GAMES);
    return ALL_INITIAL_GAMES;
  },

  // Hydrate from IndexedDB in case localStorage was cleared or quota was restricted
  async initAsyncStorage(onHydrate?: (games: Game[]) => void): Promise<Game[]> {
    try {
      const idbData = await idbGet<Game[]>(STORAGE_KEY_GAMES);
      if (idbData && Array.isArray(idbData) && idbData.length > 0) {
        // Do not overwrite newer cloud snapshot if Firestore already delivered data
        if (hasReceivedCloudGamesSnapshot && cachedGames && cachedGames.length > 0) {
          return cachedGames;
        }
        const merged = this.mergeWithLatestCodebase(idbData);
        cachedGames = merged;
        try {
          localStorage.setItem(STORAGE_KEY_GAMES, JSON.stringify(merged));
        } catch {
          try {
            const compactForLocalStorage = merged.map(({ steamSpec: _spec, ...rest }) => rest);
            localStorage.setItem(STORAGE_KEY_GAMES, JSON.stringify(compactForLocalStorage));
          } catch {
            // ignore
          }
        }
        if (onHydrate) {
          onHydrate(merged);
        }
        return merged;
      }
    } catch (e) {
      console.warn('Error reading from IndexedDB:', e);
    }
    return this.getGames();
  },

  saveGames(games: Game[]): void {
    cachedGames = games;

    // 1. Dual persistence: Save to IndexedDB (virtually unlimited quota for high-res images)
    idbSet(STORAGE_KEY_GAMES, games).catch((err) => {
      console.warn('IndexedDB save warning:', err);
    });

    // 2. Synchronous save to localStorage with graceful quota fallback (keeping all custom descriptions intact)
    try {
      localStorage.setItem(STORAGE_KEY_GAMES, JSON.stringify(games));
    } catch (e) {
      console.warn('Storage quota warning on localStorage. Compressing localStorage mirror while keeping full data in IndexedDB.', e);
      try {
        // First strip heavy cached steamSpec blobs (already stored in STEAM_SPEC_CACHE_KEY & Firestore /steamSpecs)
        const compactForLocalStorage = games.map(({ steamSpec: _spec, ...rest }) => rest);
        localStorage.setItem(STORAGE_KEY_GAMES, JSON.stringify(compactForLocalStorage));
      } catch {
        try {
          localStorage.removeItem(STORAGE_KEY_POS_SALES);
          const compactForLocalStorage = games.map(({ steamSpec: _spec, ...rest }) => rest);
          localStorage.setItem(STORAGE_KEY_GAMES, JSON.stringify(compactForLocalStorage));
        } catch (inner) {
          console.warn('Critical localStorage quota exceeded. Full catalog safely saved in IndexedDB & memory.', inner);
        }
      }
    }
  },

  // Real-time Cloud Firestore Listener: Syncs across Chrome, Firefox, Netlify & Mobile
  subscribeToGames(callback: (games: Game[]) => void): () => void {
    const collRef = collection(db, 'games');
    // Flush any queued pending operations from previous session if online
    void flushPendingGameOps();

    const unsubscribe = onSnapshot(
      collRef,
      (snapshot) => {
        if (!snapshot.empty) {
          hasReceivedCloudGamesSnapshot = true;
          const now = Date.now();
          const persistentOps = readPendingGameOps();
          const cloudGames: Game[] = [];
          const seenIds = new Set<string>();

          snapshot.forEach((docSnap) => {
            const rawDoc = docSnap.data() as Game;
            const docId = sanitizeFirestoreId(rawDoc.id || docSnap.id);
            const docData: Game = { ...rawDoc, id: docId };

            // Keep deleted items hidden while delete is pending confirmation
            const pendingDeleteExpiry = pendingLocalDeletes.get(docId);
            const persistentOp = persistentOps[docId];
            if (
              (pendingDeleteExpiry && pendingDeleteExpiry > now) ||
              persistentOp?.type === 'delete'
            ) {
              return;
            }
            if (pendingDeleteExpiry) pendingLocalDeletes.delete(docId);

            seenIds.add(docId);

            const pendingUpdate = pendingLocalUpdates.get(docId);
            if (persistentOp?.type === 'upsert' && persistentOp.game) {
              cloudGames.push(persistentOp.game);
            } else if (pendingUpdate && pendingUpdate.expiresAt > now) {
              cloudGames.push(pendingUpdate.game);
            } else {
              if (pendingUpdate) pendingLocalUpdates.delete(docId);
              cloudGames.push(docData);
            }
          });

          // Preserve any locally added games whose Firestore write is still in-flight or queued
          const pendingAdditionsToPrepend: Game[] = [];
          for (const [opId, op] of Object.entries(persistentOps)) {
            if (op.type === 'upsert' && op.game && !seenIds.has(opId)) {
              seenIds.add(opId);
              pendingAdditionsToPrepend.push(op.game);
            }
          }
          for (const [pendingId, entry] of pendingLocalUpdates.entries()) {
            if (entry.expiresAt > now && !seenIds.has(pendingId)) {
              seenIds.add(pendingId);
              pendingAdditionsToPrepend.push(entry.game);
            } else if (entry.expiresAt <= now) {
              pendingLocalUpdates.delete(pendingId);
            }
          }

          const combinedCloud =
            pendingAdditionsToPrepend.length > 0
              ? [...pendingAdditionsToPrepend, ...cloudGames]
              : cloudGames;

          // Merge cloud games with built-in codebase games to preserve defaults
          const missing = this.getMissingFromCodebase(combinedCloud);
          const merged = missing.length > 0 ? [...combinedCloud, ...missing] : combinedCloud;

          // Prevent race condition: do not overwrite local state with fewer items during active batch upload
          if (isBatchWritingGames) {
            const localGames = this.getGames();
            if (localGames.length > merged.length) {
              return;
            }
          }

          cachedGames = merged;
          this.saveGames(merged);
          callback(merged);

          // Automatically retry any pending queued operations
          if (Object.keys(persistentOps).length > 0) {
            void flushPendingGameOps();
          }

          // Automatically push any newly added codebase games to Firestore once per session
          const toPush = missing.filter((g) => !syncedCodebaseIds.has(g.id));
          if (toPush.length > 0) {
            toPush.forEach((g) => syncedCodebaseIds.add(g.id));
            const batchItems = toPush.map((g) => ({
              id: g.id,
              data: prepareGameForFirestore(g),
            }));
            atomicBatchSet('games', batchItems).catch((err) => {
              console.warn('Failed to push missing codebase games to Firestore:', err);
              toPush.forEach((g) => syncedCodebaseIds.delete(g.id));
            });
          }
        } else {
          // If Firestore is empty on first boot, seed it with ALL_INITIAL_GAMES
          ALL_INITIAL_GAMES.forEach((g) => {
            try {
              setDoc(doc(db, 'games', sanitizeFirestoreId(g.id)), prepareGameForFirestore(g)).catch(() => {});
            } catch {}
          });
        }
      },
      (error) => {
        console.warn('Firestore real-time sync listener error, falling back to local cache:', error);
        handleFirestoreError(error, OperationType.GET, 'games');
      }
    );
    return unsubscribe;
  },

  addGame(game: Omit<Game, 'id'> & { id?: string }): Game {
    const games = this.getGames();
    const newId = sanitizeFirestoreId(
      game.id && !games.some(g => g.id === game.id) 
        ? game.id 
        : `game_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`
    );
    
    const newGame: Game = {
      ...game,
      id: newId,
      createdAt: game.createdAt || new Date().toISOString(),
    };

    const opTimestamp = recordPendingUpsert(newGame);
    const updated = [newGame, ...games];
    this.saveGames(updated);

    // Instant Cloud Firestore write with durable tracking & error surfacing
    void syncSingleGameUpsertToFirestore(newGame, opTimestamp);

    return newGame;
  },

  addMultipleGames(newGames: (Omit<Game, 'id'> & { id?: string })[]): Game[] {
    const games = this.getGames();
    const now = Date.now();
    const created: Game[] = newGames.map((g, index) => {
      const cleanId = sanitizeFirestoreId(
        g.id && !games.some((item) => item.id === g.id)
          ? g.id
          : `game_${now}_${index}_${Math.random().toString(36).substring(2, 7)}`
      );
      return {
        ...g,
        id: cleanId,
        createdAt: g.createdAt || new Date().toISOString(),
      };
    });

    const timestampsById = new Map<string, number>();
    created.forEach((g) => {
      timestampsById.set(g.id, recordPendingUpsert(g));
    });

    const updated = [...created, ...games];
    this.saveGames(updated);

    // Atomic Batch Cloud Firestore write with per-item fallback so 1 bad item never drops the rest
    isBatchWritingGames = true;
    (async () => {
      try {
        const batchItems: Array<{ id: string; data: Record<string, any> }> = [];
        const failedPrecheck: Array<{ game: Game; err: unknown }> = [];
        for (const g of created) {
          try {
            batchItems.push({ id: g.id, data: prepareGameForFirestore(g) });
          } catch (err) {
            failedPrecheck.push({ game: g, err });
          }
        }

        if (failedPrecheck.length > 0) {
          for (const { game, err } of failedPrecheck) {
            const ts = timestampsById.get(game.id) || now;
            resolvePendingOp(game.id, ts);
            pendingLocalUpdates.delete(game.id);
            emitSyncError(`Sync failed for "${game.name}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (batchItems.length > 0) {
          try {
            await atomicBatchSet('games', batchItems);
            batchItems.forEach(({ id }) => {
              resolvePendingOp(id, timestampsById.get(id) || now);
            });
          } catch (batchErr) {
            console.warn('Batch write failed, falling back to per-item sync:', batchErr);
            for (const item of created) {
              if (!failedPrecheck.some((f) => f.game.id === item.id)) {
                await syncSingleGameUpsertToFirestore(item, timestampsById.get(item.id) || now);
              }
            }
          }
        }
      } finally {
        setTimeout(() => {
          isBatchWritingGames = false;
        }, 1200);
      }
    })();

    return created;
  },

  updateGame(updatedGame: Game): void {
    const games = this.getGames();
    const index = games.findIndex(g => g.id === updatedGame.id);
    const normalizedId = sanitizeFirestoreId(updatedGame.id);
    const nextGame: Game = { ...updatedGame, id: normalizedId };

    if (index !== -1) {
      games[index] = nextGame;
      const opTimestamp = recordPendingUpsert(nextGame);
      this.saveGames(games);

      void syncSingleGameUpsertToFirestore(nextGame, opTimestamp);
    }
  },

  deleteGame(id: string): void {
    const games = this.getGames();
    const target = games.find((g) => g.id === id);
    if (target && target.tag.toLowerCase().includes('steam') && target.tag.toLowerCase().includes('online')) {
      const appId =
        target.steamAppId ||
        (target.id.startsWith('steam_online_') ? Number(target.id.replace('steam_online_', '')) : null) ||
        extractSteamAppId(target.link);
      if (appId && Number.isFinite(appId) && appId > 0) {
        const cfg = this.getSteamOnlineSyncConfig();
        const nextDeleted = Array.from(new Set([...(cfg.deletedAppIds || []), appId])).slice(-500);
        this.saveSteamOnlineSyncConfig({ ...cfg, deletedAppIds: nextDeleted });
      }
    }

    const opTimestamp = recordPendingDelete(id);
    const filtered = games.filter(g => g.id !== id);
    this.saveGames(filtered);

    void syncSingleGameDeleteToFirestore(id, opTimestamp);
  },

  deleteMultipleGames(ids: string[]): void {
    const idSet = new Set(ids);
    const games = this.getGames();
    const deletedAppIdsToAdd: number[] = [];
    games.forEach((target) => {
      if (
        idSet.has(target.id) &&
        target.tag.toLowerCase().includes('steam') &&
        target.tag.toLowerCase().includes('online')
      ) {
        const appId =
          target.steamAppId ||
          (target.id.startsWith('steam_online_') ? Number(target.id.replace('steam_online_', '')) : null) ||
          extractSteamAppId(target.link);
        if (appId && Number.isFinite(appId) && appId > 0) {
          deletedAppIdsToAdd.push(appId);
        }
      }
    });
    if (deletedAppIdsToAdd.length > 0) {
      const cfg = this.getSteamOnlineSyncConfig();
      const nextDeleted = Array.from(new Set([...(cfg.deletedAppIds || []), ...deletedAppIdsToAdd])).slice(-500);
      this.saveSteamOnlineSyncConfig({ ...cfg, deletedAppIds: nextDeleted });
    }

    const opTimestamps = ids.map((id) => ({ id, ts: recordPendingDelete(id) }));
    const filtered = games.filter(g => !idSet.has(g.id));
    this.saveGames(filtered);

    (async () => {
      for (const { id, ts } of opTimestamps) {
        await syncSingleGameDeleteToFirestore(id, ts);
      }
    })();
  },

  resetToDefault(): Game[] {
    this.saveGames(ALL_INITIAL_GAMES);
    try {
      ALL_INITIAL_GAMES.forEach((g) => {
        setDoc(doc(db, 'games', sanitizeFirestoreId(g.id)), prepareGameForFirestore(g)).catch(() => {});
      });
    } catch (err) {
      console.warn('Firestore resetToDefault failed:', err);
    }
    return ALL_INITIAL_GAMES;
  },

  getSettings(): SiteSettings {
    try {
      const data = localStorage.getItem(STORAGE_KEY_SETTINGS);
      if (data) {
        const parsed = { ...DEFAULT_SETTINGS, ...JSON.parse(data) };
        if (parsed.telegramAdminHandle === '@kanigam168' || !parsed.telegramAdminHandle) {
          parsed.telegramAdminHandle = '@kanigame168';
        }
        return parsed;
      }
    } catch (e) {
      console.error('Failed to load settings', e);
    }
    return DEFAULT_SETTINGS;
  },

  // Real-time Cloud Listener for Settings & KHQR: Syncs ABA KHQR and rates across Chrome, Firefox & POS
  subscribeToSettings(callback: (settings: SiteSettings) => void): () => void {
    const docRef = doc(db, 'settings', 'general');
    const unsubscribe = onSnapshot(
      docRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const cloudData = docSnap.data();
          const merged: SiteSettings = { ...DEFAULT_SETTINGS, ...cloudData };
          if (merged.telegramAdminHandle === '@kanigam168' || !merged.telegramAdminHandle) {
            merged.telegramAdminHandle = '@kanigame168';
          }
          try {
            localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(merged));
            idbSet(STORAGE_KEY_SETTINGS, merged).catch(() => {});
          } catch {}
          callback(merged);
        } else {
          // If not in cloud yet, write default settings
          const current = this.getSettings();
          setDoc(docRef, cleanFirestoreDoc(current)).catch(() => {});
        }
      },
      (error) => {
        console.warn('Firestore settings listener error:', error);
        handleFirestoreError(error, OperationType.GET, 'settings/general');
      }
    );
    return unsubscribe;
  },

  saveSettings(settings: SiteSettings): void {
    try {
      localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(settings));
      idbSet(STORAGE_KEY_SETTINGS, settings).catch(() => {});
      const cleaned = cleanFirestoreDoc(settings);
      const bytes = getUtf8ByteLength(JSON.stringify(cleaned));
      if (bytes > 990_000) {
        emitSyncError('Settings/Cover images exceed 1MB cloud limit. Please use smaller images or Video/Image URLs.');
        return;
      }
      // Cloud Firestore sync
      setDoc(doc(db, 'settings', 'general'), cleaned).catch((err) => {
        console.warn('Firestore saveSettings warning:', err);
        if (isPermanentFirestoreWriteError(err)) {
          emitSyncError(`Failed to sync settings to cloud: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    } catch (e) {
      console.error('Failed to save settings', e);
    }
  },

  // Safe fallback for legacy listeners
  subscribeToDeletedMeta(): () => void {
    return () => {};
  },

  // User Accounts & Authentication (Admin & POS Roles)
  getUserAccounts(): UserAccountsConfig {
    if (cachedUserAccounts) {
      return cachedUserAccounts;
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY_USER_ACCOUNTS);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && parsed.admin && parsed.pos) {
          cachedUserAccounts = parsed;
          return parsed;
        }
      }
      // Check legacy credentials to preserve previous admin credentials
      const legacy = localStorage.getItem(STORAGE_KEY_CREDENTIALS);
      if (legacy) {
        const legacyParsed = JSON.parse(legacy);
        if (legacyParsed?.username && legacyParsed?.passwordHash) {
          const legacyAccounts: UserAccountsConfig = {
            admin: {
              ...DEFAULT_USER_ACCOUNTS.admin,
              username: legacyParsed.username,
              passwordHash: legacyParsed.passwordHash,
            },
            pos: { ...DEFAULT_USER_ACCOUNTS.pos },
          };
          cachedUserAccounts = legacyAccounts;
          return legacyAccounts;
        }
      }
    } catch (e) {
      console.error('Error reading user accounts', e);
    }
    cachedUserAccounts = DEFAULT_USER_ACCOUNTS;
    return DEFAULT_USER_ACCOUNTS;
  },

  saveUserAccounts(accounts: UserAccountsConfig): void {
    cachedUserAccounts = { ...accounts };
    try {
      localStorage.setItem(STORAGE_KEY_USER_ACCOUNTS, JSON.stringify(accounts));
      idbSet(STORAGE_KEY_USER_ACCOUNTS, accounts).catch(() => {});
      // Keep legacy credentials updated as well
      localStorage.setItem(
        STORAGE_KEY_CREDENTIALS,
        JSON.stringify({
          username: accounts.admin.username,
          passwordHash: accounts.admin.passwordHash,
        })
      );

      // Sync with Firestore doc /settings/userAccounts
      setDoc(doc(db, 'settings', 'userAccounts'), cleanFirestoreDoc(accounts)).catch((err) => {
        console.warn('Firestore userAccounts save warning:', err);
      });
    } catch (e) {
      console.error('Failed to save user accounts', e);
    }
  },

  subscribeToUserAccounts(callback: (accounts: UserAccountsConfig) => void): () => void {
    try {
      const docRef = doc(db, 'settings', 'userAccounts');
      const unsub = onSnapshot(
        docRef,
        (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data() as any;
            if (data?.admin?.passwordHash && data?.pos?.passwordHash) {
              const merged: UserAccountsConfig = {
                admin: { ...DEFAULT_USER_ACCOUNTS.admin, ...data.admin },
                pos: { ...DEFAULT_USER_ACCOUNTS.pos, ...data.pos },
              };
              cachedUserAccounts = merged;
              localStorage.setItem(STORAGE_KEY_USER_ACCOUNTS, JSON.stringify(merged));
              idbSet(STORAGE_KEY_USER_ACCOUNTS, merged).catch(() => {});
              callback(merged);
            }
          } else {
            // Seed cloud if doc does not exist yet
            const current = this.getUserAccounts();
            setDoc(docRef, cleanFirestoreDoc(current)).catch(() => {});
          }
        },
        (error) => {
          console.warn('Firestore userAccounts listener notice:', error);
        }
      );
      return unsub;
    } catch {
      return () => {};
    }
  },

  updateUserAccount(role: UserRole, username: string, passwordHash: string): boolean {
    try {
      const accounts = this.getUserAccounts();
      const cleanUser = username.trim();
      const cleanPass = passwordHash.trim();
      if (!cleanUser || !cleanPass) return false;

      if (role === 'admin') {
        accounts.admin = {
          ...accounts.admin,
          username: cleanUser,
          passwordHash: cleanPass,
          updatedAt: new Date().toISOString(),
        };
      } else {
        accounts.pos = {
          ...accounts.pos,
          username: cleanUser,
          passwordHash: cleanPass,
          updatedAt: new Date().toISOString(),
        };
      }

      this.saveUserAccounts(accounts);
      return true;
    } catch (e) {
      console.error('Failed to update user account', e);
      return false;
    }
  },

  // Backward compatibility
  getAdminCredentials() {
    return this.getUserAccounts().admin;
  },

  updateAdminCredentials(username: string, passwordHash: string): boolean {
    return this.updateUserAccount('admin', username, passwordHash);
  },

  // Helper: Verify credentials against a specific accounts object
  checkCredentials(
    username: string,
    pass: string,
    accounts: UserAccountsConfig
  ): { success: boolean; role?: UserRole; username?: string; displayName?: string; error?: string } {
    const inputUser = username.trim().toLowerCase();
    const inputPass = pass.trim();

    // 1. Check Admin Credentials
    const adminUser = accounts.admin.username.trim().toLowerCase();
    const isAdminUserMatch = !inputUser || inputUser === adminUser || inputUser === 'admin';
    if (isAdminUserMatch && inputPass === accounts.admin.passwordHash.trim()) {
      const auth: AdminAuth = {
        isAuthenticated: true,
        username: accounts.admin.username,
        role: 'admin',
        displayName: accounts.admin.displayName,
        token: `token_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
        loginTime: new Date().toISOString(),
      };
      localStorage.setItem(STORAGE_KEY_AUTH, JSON.stringify(auth));
      return {
        success: true,
        role: 'admin',
        username: accounts.admin.username,
        displayName: accounts.admin.displayName,
      };
    }

    // 2. Check POS Cashier Credentials
    const posUser = accounts.pos.username.trim().toLowerCase();
    const isPosUserMatch = inputUser === posUser || (!inputUser && inputPass === accounts.pos.passwordHash.trim());
    if (isPosUserMatch && inputPass === accounts.pos.passwordHash.trim()) {
      const auth: AdminAuth = {
        isAuthenticated: true,
        username: accounts.pos.username,
        role: 'pos',
        displayName: accounts.pos.displayName,
        token: `token_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
        loginTime: new Date().toISOString(),
      };
      localStorage.setItem(STORAGE_KEY_AUTH, JSON.stringify(auth));
      return {
        success: true,
        role: 'pos',
        username: accounts.pos.username,
        displayName: accounts.pos.displayName,
      };
    }

    return {
      success: false,
      error: 'Username ឬ Password មិនត្រឹមត្រូវទេ! (Incorrect username or password)',
    };
  },

  // Authenticate against Admin or POS user (checks local memory/storage first, falls back to direct Firestore fetch)
  async login(
    username: string,
    pass: string
  ): Promise<{ success: boolean; role?: UserRole; username?: string; displayName?: string; error?: string }> {
    // 1. Fast local verification
    const localAccounts = this.getUserAccounts();
    const localResult = this.checkCredentials(username, pass, localAccounts);
    if (localResult.success) {
      return localResult;
    }

    // 2. If local failed (e.g. password was changed on another device/tab), check Firestore directly
    try {
      const docRef = doc(db, 'settings', 'userAccounts');
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const cloudData = snap.data() as any;
        if (cloudData?.admin?.passwordHash && cloudData?.pos?.passwordHash) {
          const freshAccounts: UserAccountsConfig = {
            admin: { ...DEFAULT_USER_ACCOUNTS.admin, ...cloudData.admin },
            pos: { ...DEFAULT_USER_ACCOUNTS.pos, ...cloudData.pos },
          };
          cachedUserAccounts = freshAccounts;
          localStorage.setItem(STORAGE_KEY_USER_ACCOUNTS, JSON.stringify(freshAccounts));
          idbSet(STORAGE_KEY_USER_ACCOUNTS, freshAccounts).catch(() => {});
          return this.checkCredentials(username, pass, freshAccounts);
        }
      }
    } catch (err) {
      console.warn('Firestore live login verification note:', err);
    }

    return localResult;
  },

  // Synchronous login helper if needed
  loginSync(
    username: string,
    pass: string
  ): { success: boolean; role?: UserRole; username?: string; displayName?: string; error?: string } {
    return this.checkCredentials(username, pass, this.getUserAccounts());
  },

  getAuthSession(): AdminAuth | null {
    try {
      const data = localStorage.getItem(STORAGE_KEY_AUTH);
      if (data) {
        const auth = JSON.parse(data);
        if (auth && auth.isAuthenticated) {
          return {
            ...auth,
            role: auth.role || 'admin', // default to admin for existing sessions
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  },

  getCurrentUserRole(): UserRole | null {
    const session = this.getAuthSession();
    return session?.role || null;
  },

  isAdmin(): boolean {
    return this.getCurrentUserRole() === 'admin';
  },

  isPosOnly(): boolean {
    return this.getCurrentUserRole() === 'pos';
  },

  isLoggedIn(): boolean {
    return !!this.getAuthSession()?.isAuthenticated;
  },

  logout(): void {
    localStorage.removeItem(STORAGE_KEY_AUTH);
  },

  // Pricing helper
  getGamePrice(game: Game): number {
    if (typeof game.price === 'number') {
      return game.price;
    }
    const tagLower = (game.tag || '').toLowerCase();
    if (tagLower.includes('free') || tagLower.includes('ថែម') || tagLower.includes('external')) {
      return 0;
    }
    // Default price is $5.00
    return 5.0;
  },

  // POS Sales Management
  getSales(): POSSaleRecord[] {
    try {
      const data = localStorage.getItem(STORAGE_KEY_POS_SALES);
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('Failed to load POS sales', e);
    }
    return [];
  },

  // Real-time Cloud Listener for POS Sales: Syncs sales and cashier receipts across Chrome, Firefox & Mobile
  subscribeToSales(callback: (sales: POSSaleRecord[]) => void): () => void {
    const collRef = collection(db, 'sales');
    const unsubscribe = onSnapshot(
      collRef,
      (snapshot) => {
        const cloudSales: POSSaleRecord[] = [];
        snapshot.forEach((docSnap) => {
          cloudSales.push(docSnap.data() as POSSaleRecord);
        });
        // Sort newest first
        cloudSales.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
        try {
          localStorage.setItem(STORAGE_KEY_POS_SALES, JSON.stringify(cloudSales));
          idbSet(STORAGE_KEY_POS_SALES, cloudSales).catch(() => {});
        } catch {}
        callback(cloudSales);
      },
      (error) => {
        console.warn('Firestore sales listener error:', error);
        handleFirestoreError(error, OperationType.GET, 'sales');
      }
    );
    return unsubscribe;
  },

  saveSale(sale: POSSaleRecord): void {
    try {
      const sales = this.getSales();
      const updated = [sale, ...sales];
      localStorage.setItem(STORAGE_KEY_POS_SALES, JSON.stringify(updated));
      idbSet(STORAGE_KEY_POS_SALES, updated).catch(() => {});

      // Sync sale to Firestore
      try {
        setDoc(doc(db, 'sales', sale.id), cleanFirestoreDoc(sale)).catch((err) => {
          console.warn('Firestore sale sync failed:', err);
        });
      } catch (err) {
        console.warn('Firestore sale sync failed:', err);
      }

      // Auto-populate into Daily Report table with POS transaction linkage
      try {
        const saleDateObj = new Date(sale.date);
        const saleDate = formatReportDate(saleDateObj);
        const saleMonthKey = getReportMonthKeyFromDateObj(saleDateObj);
        const currentReportRows = this.getReportRows();
        const newRows: DailyReportRow[] = sale.items.map((item, idx) => {
          const tagLower = (item.tag || '').toLowerCase();
          let cat: ReportCategory = 'Product';
          if (tagLower.includes('steam')) {
            cat = 'Steam offline';
          } else if (tagLower.includes('account')) {
            cat = 'Account';
          } else if (tagLower.includes('product')) {
            cat = 'Product';
          }
          const sellOut = Number(item.subtotal) || 0;
          const unitCost = item.costPrice !== undefined ? Number(item.costPrice) : 0;
          const buyIn = unitCost * (item.quantity || 1);
          const profit = sellOut - buyIn;
          return {
            id: `pos_row_${sale.id}_${item.id}_${idx}`,
            gameName: item.name,
            category: cat,
            buyIn,
            sellOut,
            profit,
            date: saleDate,
            monthKey: saleMonthKey,
            source: 'pos',
            posSaleId: sale.id,
            receiptNo: sale.receiptNo,
            quantity: item.quantity,
          };
        });
        const combined = [...newRows, ...currentReportRows];
        this.saveReportRows(combined);
      } catch (err) {
        console.warn('Auto-log sale to report warning:', err);
      }
    } catch (e) {
      console.error('Failed to save POS sale', e);
    }
  },

  deleteSale(id: string): void {
    try {
      const sales = this.getSales();
      const targetSale = sales.find((s) => s.id === id);
      const filtered = sales.filter((s) => s.id !== id);
      localStorage.setItem(STORAGE_KEY_POS_SALES, JSON.stringify(filtered));
      idbSet(STORAGE_KEY_POS_SALES, filtered).catch(() => {});

      // Delete from Firestore
      deleteDoc(doc(db, 'sales', id)).catch(() => {});

      // Void/remove corresponding rows from daily report
      const rows = this.getReportRows();
      const remainingRows = rows.filter(
        (r) => r.posSaleId !== id && (!targetSale || r.receiptNo !== targetSale.receiptNo)
      );
      this.saveReportRows(remainingRows);
    } catch (e) {
      console.error('Failed to delete sale', e);
    }
  },

  clearSales(): void {
    try {
      const sales = this.getSales();
      localStorage.removeItem(STORAGE_KEY_POS_SALES);
      idbSet(STORAGE_KEY_POS_SALES, []).catch(() => {});

      // Delete each sale doc from Firestore
      sales.forEach((s) => {
        deleteDoc(doc(db, 'sales', s.id)).catch(() => {});
      });

      // Remove all POS rows from report
      const rows = this.getReportRows();
      const posRows = rows.filter((r) => r.source === 'pos');
      posRows.forEach((r) => {
        deleteDoc(doc(db, 'reportRows', r.id)).catch(() => {});
      });
      const manualOnly = rows.filter((r) => r.source !== 'pos');
      this.saveReportRows(manualOnly);
    } catch (e) {
      console.error('Failed to clear sales', e);
    }
  },

  // Synchronize Daily Report directly with all POS Transactions
  syncReportWithPosSales(mode: 'merge' | 'rebuild_all' = 'merge'): {
    addedCount: number;
    totalRows: number;
  } {
    const sales = this.getSales();
    const currentRows = this.getReportRows();

    if (mode === 'rebuild_all') {
      const manualRows = currentRows.filter((r) => r.source !== 'pos');
      const posRows: DailyReportRow[] = [];

      sales.forEach((sale) => {
        const saleDateObj = new Date(sale.date);
        const saleDate = formatReportDate(saleDateObj);
        const saleMonthKey = getReportMonthKeyFromDateObj(saleDateObj);
        sale.items.forEach((item, idx) => {
          const tagLower = (item.tag || '').toLowerCase();
          let cat: ReportCategory = 'Product';
          if (tagLower.includes('steam')) {
            cat = 'Steam offline';
          } else if (tagLower.includes('account')) {
            cat = 'Account';
          } else if (tagLower.includes('product')) {
            cat = 'Product';
          }
          const sellOut = Number(item.subtotal) || 0;
          const unitCost = item.costPrice !== undefined ? Number(item.costPrice) : 0;
          const buyIn = unitCost * (item.quantity || 1);
          const profit = sellOut - buyIn;

          posRows.push({
            id: `pos_row_${sale.id}_${item.id}_${idx}`,
            gameName: item.name,
            category: cat,
            buyIn,
            sellOut,
            profit,
            date: saleDate,
            monthKey: saleMonthKey,
            source: 'pos',
            posSaleId: sale.id,
            receiptNo: sale.receiptNo,
            quantity: item.quantity,
          });
        });
      });

      const combined = [...posRows, ...manualRows];
      this.saveReportRows(combined);
      return { addedCount: posRows.length, totalRows: combined.length };
    }

    // Default 'merge' mode: find POS sales that haven't been logged to report yet
    const existingSaleIds = new Set(
      currentRows.filter((r) => r.posSaleId).map((r) => r.posSaleId)
    );
    const existingReceiptNos = new Set(
      currentRows.filter((r) => r.receiptNo).map((r) => r.receiptNo)
    );

    const newRowsToAppend: DailyReportRow[] = [];
    sales.forEach((sale) => {
      if (!existingSaleIds.has(sale.id) && !existingReceiptNos.has(sale.receiptNo)) {
        const saleDateObj = new Date(sale.date);
        const saleDate = formatReportDate(saleDateObj);
        const saleMonthKey = getReportMonthKeyFromDateObj(saleDateObj);
        sale.items.forEach((item, idx) => {
          const tagLower = (item.tag || '').toLowerCase();
          let cat: ReportCategory = 'Product';
          if (tagLower.includes('steam')) {
            cat = 'Steam offline';
          } else if (tagLower.includes('account')) {
            cat = 'Account';
          } else if (tagLower.includes('product')) {
            cat = 'Product';
          }
          const sellOut = Number(item.subtotal) || 0;
          const unitCost = item.costPrice !== undefined ? Number(item.costPrice) : 0;
          const buyIn = unitCost * (item.quantity || 1);
          const profit = sellOut - buyIn;

          newRowsToAppend.push({
            id: `pos_row_${sale.id}_${item.id}_${idx}`,
            gameName: item.name,
            category: cat,
            buyIn,
            sellOut,
            profit,
            date: saleDate,
            monthKey: saleMonthKey,
            source: 'pos',
            posSaleId: sale.id,
            receiptNo: sale.receiptNo,
            quantity: item.quantity,
          });
        });
      }
    });

    if (newRowsToAppend.length > 0) {
      const combined = [...newRowsToAppend, ...currentRows];
      this.saveReportRows(combined);
      return { addedCount: newRowsToAppend.length, totalRows: combined.length };
    }

    return { addedCount: 0, totalRows: currentRows.length };
  },

  markReportInitialized(): void {
    try {
      localStorage.setItem(STORAGE_KEY_REPORT_INITIALIZED, 'true');
      setDoc(doc(db, 'settings', 'reportMeta'), { initialized: true }, { merge: true }).catch(() => {});
    } catch {}
  },

  isReportInitialized(): boolean {
    try {
      return localStorage.getItem(STORAGE_KEY_REPORT_INITIALIZED) === 'true';
    } catch {
      return false;
    }
  },

  // Daily Financial Report Rows Management
  getReportRows(): DailyReportRow[] {
    try {
      const data = localStorage.getItem(STORAGE_KEY_REPORT_ROWS);
      if (data !== null) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('Failed to load report rows', e);
    }
    // If the report was ever initialized, a missing/null value means the user emptied it: return []
    if (this.isReportInitialized()) {
      return [];
    }
    // Only pre-populate if key never existed in localStorage and never initialized
    this.markReportInitialized();
    this.saveReportRows(INITIAL_REPORT_ROWS);
    return INITIAL_REPORT_ROWS;
  },

  // Real-time Cloud Listener for Daily Financial Report Rows
  subscribeToReportRows(callback: (rows: DailyReportRow[]) => void): () => void {
    const collRef = collection(db, 'reportRows');
    const unsubscribe = onSnapshot(
      collRef,
      (snapshot) => {
        if (!snapshot.empty) {
          const cloudRows: DailyReportRow[] = [];
          snapshot.forEach((docSnap) => {
            cloudRows.push(docSnap.data() as DailyReportRow);
          });
          cloudRows.sort((a: any, b: any) => {
            if (typeof a.sortIndex === 'number' && typeof b.sortIndex === 'number') {
              return a.sortIndex - b.sortIndex;
            }
            return 0;
          });
          this.markReportInitialized();

          // Prevent race condition: do not overwrite local state with fewer items during active batch upload
          if (isBatchWritingReportRows) {
            const localRows = this.getReportRows();
            if (localRows.length > cloudRows.length) {
              return;
            }
          }

          try {
            localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(cloudRows));
            idbSet(STORAGE_KEY_REPORT_ROWS, cloudRows).catch(() => {});
          } catch {}
          callback(cloudRows);
        } else {
          // If Firestore collection is empty, check if it was already initialized
          if (this.isReportInitialized()) {
            // User intentionally deleted or cleared all rows: do NOT rollback or re-seed!
            try {
              localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify([]));
              idbSet(STORAGE_KEY_REPORT_ROWS, []).catch(() => {});
            } catch {}
            callback([]);
            return;
          }

          // Check cloud reportMeta doc before deciding whether to seed
          getDoc(doc(db, 'settings', 'reportMeta'))
            .then((metaSnap) => {
              if (metaSnap.exists() && metaSnap.data()?.initialized) {
                // Cloud already initialized: user has an empty report. Deliver []!
                this.markReportInitialized();
                try {
                  localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify([]));
                  idbSet(STORAGE_KEY_REPORT_ROWS, []).catch(() => {});
                } catch {}
                callback([]);
              } else {
                // First boot only on clean project: seed once and mark initialized
                this.markReportInitialized();
                INITIAL_REPORT_ROWS.forEach((r, idx) => {
                  setDoc(doc(db, 'reportRows', r.id), cleanFirestoreDoc({ ...r, sortIndex: idx })).catch(() => {});
                });
              }
            })
            .catch(() => {
              callback([]);
            });
        }
      },
      (error) => {
        console.warn('Firestore reportRows listener error:', error);
        handleFirestoreError(error, OperationType.GET, 'reportRows');
      }
    );
    return unsubscribe;
  },

  saveReportRows(rows: DailyReportRow[]): void {
    try {
      this.markReportInitialized();

      // Ensure every row has a sanitized ID
      const sanitizedRows: DailyReportRow[] = rows.map((r, idx) => ({
        ...r,
        id: sanitizeFirestoreId(r.id || `rep_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`),
      }));

      // Find any removed documents from previous state and delete them from Firestore
      const existing = this.getReportRows();
      const newIds = new Set(sanitizedRows.map((r) => r.id));
      const idsToDelete = existing.filter((r) => !newIds.has(r.id)).map((r) => r.id);

      // Save to local cache first for instant feedback
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(sanitizedRows));
      idbSet(STORAGE_KEY_REPORT_ROWS, sanitizedRows).catch(() => {});

      // Atomic batch sync to Firestore to guarantee all items write together
      isBatchWritingReportRows = true;
      (async () => {
        try {
          if (idsToDelete.length > 0) {
            await atomicBatchDelete('reportRows', idsToDelete);
          }
          const batchItems = sanitizedRows.map((r, idx) => ({
            id: r.id,
            data: { ...r, sortIndex: idx },
          }));
          await atomicBatchSet('reportRows', batchItems);
        } catch (err) {
          console.warn('Firestore atomic batch saveReportRows warning:', err);
        } finally {
          setTimeout(() => {
            isBatchWritingReportRows = false;
          }, 800);
        }
      })();
    } catch (e) {
      console.error('Failed to save report rows', e);
    }
  },

  clearManualReportRows(): void {
    this.markReportInitialized();
    const current = this.getReportRows();
    const manualRows = current.filter((r) => r.source !== 'pos');
    const posOnly = current.filter((r) => r.source === 'pos');

    try {
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(posOnly));
      idbSet(STORAGE_KEY_REPORT_ROWS, posOnly).catch(() => {});
    } catch {}

    isBatchWritingReportRows = true;
    (async () => {
      try {
        const idsToDelete = manualRows.map((r) => r.id);
        await atomicBatchDelete('reportRows', idsToDelete);
        const batchItems = posOnly.map((r, idx) => ({
          id: r.id,
          data: { ...r, sortIndex: idx },
        }));
        await atomicBatchSet('reportRows', batchItems);
      } catch (err) {
        console.warn('Firestore clearManualReportRows atomic batch warning:', err);
      } finally {
        setTimeout(() => {
          isBatchWritingReportRows = false;
        }, 800);
      }
    })();
  },

  clearAllReportRows(): void {
    this.markReportInitialized();
    const current = this.getReportRows();

    try {
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify([]));
      idbSet(STORAGE_KEY_REPORT_ROWS, []).catch(() => {});
    } catch {}

    isBatchWritingReportRows = true;
    (async () => {
      try {
        const idsToDelete = current.map((r) => r.id);
        await atomicBatchDelete('reportRows', idsToDelete);
      } catch (err) {
        console.warn('Firestore clearAllReportRows atomic batch warning:', err);
      } finally {
        setTimeout(() => {
          isBatchWritingReportRows = false;
        }, 800);
      }
    })();
  },

  clearManualReportRowsForMonth(monthKey: string): void {
    this.markReportInitialized();
    const current = this.getReportRows();
    const rowsToDelete = current.filter(
      (r) => r.source !== 'pos' && getReportRowMonthKey(r) === monthKey
    );
    const remaining = current.filter(
      (r) => r.source === 'pos' || getReportRowMonthKey(r) !== monthKey
    );

    try {
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(remaining));
      idbSet(STORAGE_KEY_REPORT_ROWS, remaining).catch(() => {});
    } catch {}

    isBatchWritingReportRows = true;
    (async () => {
      try {
        const idsToDelete = rowsToDelete.map((r) => r.id);
        await atomicBatchDelete('reportRows', idsToDelete);
        const batchItems = remaining.map((r, idx) => ({
          id: r.id,
          data: { ...r, sortIndex: idx },
        }));
        await atomicBatchSet('reportRows', batchItems);
      } catch (err) {
        console.warn('Firestore clearManualReportRowsForMonth atomic batch warning:', err);
      } finally {
        setTimeout(() => {
          isBatchWritingReportRows = false;
        }, 800);
      }
    })();
  },

  clearAllReportRowsForMonth(monthKey: string): void {
    this.markReportInitialized();
    const current = this.getReportRows();
    const rowsToDelete = current.filter((r) => getReportRowMonthKey(r) === monthKey);
    const remaining = current.filter((r) => getReportRowMonthKey(r) !== monthKey);

    try {
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(remaining));
      idbSet(STORAGE_KEY_REPORT_ROWS, remaining).catch(() => {});
    } catch {}

    isBatchWritingReportRows = true;
    (async () => {
      try {
        const idsToDelete = rowsToDelete.map((r) => r.id);
        await atomicBatchDelete('reportRows', idsToDelete);
        const batchItems = remaining.map((r, idx) => ({
          id: r.id,
          data: { ...r, sortIndex: idx },
        }));
        await atomicBatchSet('reportRows', batchItems);
      } catch (err) {
        console.warn('Firestore clearAllReportRowsForMonth atomic batch warning:', err);
      } finally {
        setTimeout(() => {
          isBatchWritingReportRows = false;
        }, 800);
      }
    })();
  },

  resetReportRowsToDefault(): DailyReportRow[] {
    this.clearAllReportRows();
    INITIAL_REPORT_ROWS.forEach((r, idx) => {
      setDoc(doc(db, 'reportRows', r.id), cleanFirestoreDoc({ ...r, sortIndex: idx })).catch(() => {});
    });
    localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(INITIAL_REPORT_ROWS));
    idbSet(STORAGE_KEY_REPORT_ROWS, INITIAL_REPORT_ROWS).catch(() => {});
    this.markReportInitialized();
    return INITIAL_REPORT_ROWS;
  },

  addReportRow(row: Omit<DailyReportRow, 'id'> & { id?: string }): DailyReportRow {
    const rows = this.getReportRows();
    const cleanId = sanitizeFirestoreId(row.id || `rep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
    const newRow: DailyReportRow = {
      ...row,
      id: cleanId,
      monthKey: getReportRowMonthKey(row),
      profit: (row.sellOut || 0) - (row.buyIn || 0),
    };
    const updated = [newRow, ...rows];
    this.saveReportRows(updated);
    return newRow;
  },

  addMultipleReportRows(newRows: (Omit<DailyReportRow, 'id'> & { id?: string })[]): DailyReportRow[] {
    const rows = this.getReportRows();
    const now = Date.now();
    const created: DailyReportRow[] = newRows.map((r, idx) => {
      const buyIn = Number(r.buyIn) || 0;
      const sellOut = Number(r.sellOut) || 0;
      const profit = r.profit !== undefined ? Number(r.profit) : sellOut - buyIn;
      const cleanId = sanitizeFirestoreId(r.id || `rep_${now}_${idx}_${Math.random().toString(36).substring(2, 6)}`);
      return {
        ...r,
        id: cleanId,
        monthKey: getReportRowMonthKey(r),
        buyIn,
        sellOut,
        profit,
        source: r.source || 'manual',
      };
    });
    const combined = [...created, ...rows];
    this.saveReportRows(combined);
    return created;
  },

  replaceManualReportRowsForMonth(
    monthKey: string,
    newRows: (Omit<DailyReportRow, 'id'> & { id?: string })[]
  ): DailyReportRow[] {
    const existing = this.getReportRows();
    const preserved = existing.filter(
      (r) => r.source === 'pos' || getReportRowMonthKey(r) !== monthKey
    );
    const now = Date.now();
    const created: DailyReportRow[] = newRows.map((r, idx) => {
      const buyIn = Number(r.buyIn) || 0;
      const sellOut = Number(r.sellOut) || 0;
      const profit = r.profit !== undefined ? Number(r.profit) : sellOut - buyIn;
      const cleanId = sanitizeFirestoreId(r.id || `rep_${now}_${idx}_${Math.random().toString(36).substring(2, 6)}`);
      return {
        ...r,
        id: cleanId,
        monthKey: r.monthKey || monthKey,
        buyIn,
        sellOut,
        profit,
        source: 'manual',
      };
    });
    const combined = [...created, ...preserved];
    this.saveReportRows(combined);
    return created;
  },

  replaceManualReportRows(newRows: (Omit<DailyReportRow, 'id'> & { id?: string })[]): DailyReportRow[] {
    const existing = this.getReportRows();
    const posOnly = existing.filter((r) => r.source === 'pos');
    const now = Date.now();
    const created: DailyReportRow[] = newRows.map((r, idx) => {
      const buyIn = Number(r.buyIn) || 0;
      const sellOut = Number(r.sellOut) || 0;
      const profit = r.profit !== undefined ? Number(r.profit) : sellOut - buyIn;
      const cleanId = sanitizeFirestoreId(r.id || `rep_${now}_${idx}_${Math.random().toString(36).substring(2, 6)}`);
      return {
        ...r,
        id: cleanId,
        monthKey: getReportRowMonthKey(r),
        buyIn,
        sellOut,
        profit,
        source: 'manual',
      };
    });
    const combined = [...created, ...posOnly];
    this.saveReportRows(combined);
    return created;
  },

  updateReportRow(id: string, updates: Partial<DailyReportRow>): void {
    const rows = this.getReportRows();
    let updatedTarget: DailyReportRow | null = null;
    const updated = rows.map((r) => {
      if (r.id === id) {
        const buyIn = updates.buyIn !== undefined ? updates.buyIn : r.buyIn;
        const sellOut = updates.sellOut !== undefined ? updates.sellOut : r.sellOut;
        const profit = sellOut - buyIn;
        const nextMonthKey =
          updates.monthKey ||
          (updates.date && updates.date !== r.date
            ? parseReportDateToMonthKey(updates.date, r.monthKey || DEFAULT_LEGACY_REPORT_MONTH)
            : r.monthKey);
        updatedTarget = {
          ...r,
          ...updates,
          ...(nextMonthKey ? { monthKey: nextMonthKey } : {}),
          buyIn,
          sellOut,
          profit,
        };
        return updatedTarget;
      }
      return r;
    });
    this.saveReportRows(updated);

    if (updatedTarget) {
      try {
        setDoc(doc(db, 'reportRows', id), cleanFirestoreDoc(updatedTarget), { merge: true }).catch(() => {});
      } catch (err) {
        console.warn('Firestore updateReportRow failed:', err);
      }
    }
  },

  deleteReportRow(id: string): void {
    this.markReportInitialized();
    try {
      deleteDoc(doc(db, 'reportRows', id)).catch(() => {});
    } catch (err) {
      console.warn('Firestore deleteReportRow failed:', err);
    }

    const rows = this.getReportRows();
    const filtered = rows.filter((r) => r.id !== id);
    try {
      localStorage.setItem(STORAGE_KEY_REPORT_ROWS, JSON.stringify(filtered));
      idbSet(STORAGE_KEY_REPORT_ROWS, filtered).catch(() => {});
    } catch {}
  },

  markExpensesInitialized(): void {
    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES_INITIALIZED, 'true');
      setDoc(doc(db, 'settings', 'expenseMeta'), { initialized: true }, { merge: true }).catch(() => {});
    } catch {}
  },

  isExpensesInitialized(): boolean {
    try {
      return localStorage.getItem(STORAGE_KEY_EXPENSES_INITIALIZED) === 'true';
    } catch {
      return false;
    }
  },

  // Real-time Cloud Listener for Operating Expenses
  subscribeToExpenses(callback: (expenses: ExpenseItem[]) => void): () => void {
    const collRef = collection(db, 'expenses');
    const unsubscribe = onSnapshot(
      collRef,
      (snapshot) => {
        if (!snapshot.empty) {
          const cloudExpenses: ExpenseItem[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data() as any;
            cloudExpenses.push({
              ...data,
              id: data.id || docSnap.id,
              name: String(data.name ?? ''),
              price: Number(data.price) || 0,
            });
          });
          cloudExpenses.sort((a: any, b: any) => {
            const aHas = typeof a.sortIndex === 'number';
            const bHas = typeof b.sortIndex === 'number';
            if (aHas && bHas) {
              return a.sortIndex - b.sortIndex;
            }
            if (aHas) return -1;
            if (bHas) return 1;
            return String(a.id).localeCompare(String(b.id));
          });
          this.markExpensesInitialized();

          // Prevent race condition during batch writes
          if (isBatchWritingExpenses) {
            const localExpenses = this.getExpenses();
            if (localExpenses.length > cloudExpenses.length) {
              return;
            }
          }

          try {
            localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(cloudExpenses));
            idbSet(STORAGE_KEY_EXPENSES, cloudExpenses).catch(() => {});
          } catch {}
          callback(cloudExpenses);
        } else {
          // If Firestore collection is empty, check if it was already initialized
          if (this.isExpensesInitialized()) {
            try {
              localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify([]));
              idbSet(STORAGE_KEY_EXPENSES, []).catch(() => {});
            } catch {}
            callback([]);
            return;
          }

          // Check cloud expenseMeta doc before deciding whether to seed
          getDoc(doc(db, 'settings', 'expenseMeta'))
            .then((metaSnap) => {
              if (metaSnap.exists() && metaSnap.data()?.initialized) {
                this.markExpensesInitialized();
                try {
                  localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify([]));
                  idbSet(STORAGE_KEY_EXPENSES, []).catch(() => {});
                } catch {}
                callback([]);
              } else {
                // First boot only on clean project: seed once and mark initialized
                this.markExpensesInitialized();
                const batchItems = INITIAL_EXPENSES.map((e, idx) => ({
                  id: e.id,
                  data: { ...e, sortIndex: idx },
                }));
                atomicBatchSet('expenses', batchItems).catch((err) => {
                  console.warn('Firestore initial expense seed warning:', err);
                });
              }
            })
            .catch(() => {
              callback([]);
            });
        }
      },
      (error) => {
        console.warn('Firestore expenses listener error:', error);
        handleFirestoreError(error, OperationType.GET, 'expenses');
      }
    );
    return unsubscribe;
  },

  // Expense Management
  getExpenses(): ExpenseItem[] {
    try {
      const data = localStorage.getItem(STORAGE_KEY_EXPENSES);
      if (data !== null) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('Failed to load expenses', e);
    }
    if (this.isExpensesInitialized()) {
      return [];
    }
    // Cache locally until Firestore snapshot resolves — never overwrite Firestore with defaults from getExpenses()!
    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(INITIAL_EXPENSES));
    } catch {}
    return INITIAL_EXPENSES;
  },

  saveExpenses(expenses: ExpenseItem[]): void {
    try {
      this.markExpensesInitialized();
      const sanitizedExpenses: ExpenseItem[] = expenses.map((e, idx) => ({
        ...e,
        id: sanitizeFirestoreId(e.id || `exp_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`),
        price: Number(e.price) || 0,
      }));

      const existing = this.getExpenses();
      const newIds = new Set(sanitizedExpenses.map((e) => e.id));
      const idsToDelete = existing.filter((e) => !newIds.has(e.id)).map((e) => e.id);

      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(sanitizedExpenses));
      idbSet(STORAGE_KEY_EXPENSES, sanitizedExpenses).catch(() => {});

      isBatchWritingExpenses = true;
      (async () => {
        try {
          if (idsToDelete.length > 0) {
            await atomicBatchDelete('expenses', idsToDelete);
          }
          const batchItems = sanitizedExpenses.map((e, idx) => ({
            id: e.id,
            data: { ...e, sortIndex: idx },
          }));
          await atomicBatchSet('expenses', batchItems);
        } catch (err) {
          console.warn('Firestore atomic batch saveExpenses warning:', err);
          if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
            handleFirestoreError(err, OperationType.WRITE, 'expenses');
          }
        } finally {
          setTimeout(() => {
            isBatchWritingExpenses = false;
          }, 800);
        }
      })();
    } catch (e) {
      console.error('Failed to save expenses', e);
    }
  },

  addExpense(item: Omit<ExpenseItem, 'id'> & { id?: string }): ExpenseItem {
    this.markExpensesInitialized();
    const expenses = this.getExpenses();
    const cleanId = sanitizeFirestoreId(
      item.id || `exp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`
    );
    const newItem: ExpenseItem = {
      ...item,
      id: cleanId,
      price: Number(item.price) || 0,
      monthKey: getExpenseMonthKey(item),
    };
    const sortIndex = expenses.length;
    const updated = [...expenses, newItem];

    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(updated));
      idbSet(STORAGE_KEY_EXPENSES, updated).catch(() => {});
    } catch {}

    setDoc(
      doc(db, 'expenses', newItem.id),
      cleanFirestoreDoc({ ...newItem, sortIndex })
    ).catch((err) => {
      console.warn('Firestore addExpense failed:', err);
      if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
        handleFirestoreError(err, OperationType.CREATE, `expenses/${newItem.id}`);
      }
    });

    return newItem;
  },

  copyExpensesToMonth(
    sourceMonthKey: string,
    targetMonthKey: string,
    zeroPrices: boolean = true
  ): ExpenseItem[] {
    this.markExpensesInitialized();
    const expenses = this.getExpenses();
    const sourceItems = expenses.filter((e) => getExpenseMonthKey(e) === sourceMonthKey);
    const templateItems = sourceItems.length > 0 ? sourceItems : INITIAL_EXPENSES;
    const now = Date.now();

    const created: ExpenseItem[] = templateItems.map((e, idx) => ({
      id: sanitizeFirestoreId(`exp_${targetMonthKey.replace('-', '')}_${now}_${idx}_${Math.random().toString(36).substring(2, 5)}`),
      name: e.name,
      price: zeroPrices ? 0 : Number(e.price) || 0,
      monthKey: targetMonthKey,
    }));

    const startIdx = expenses.length;
    const updated = [...expenses, ...created];

    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(updated));
      idbSet(STORAGE_KEY_EXPENSES, updated).catch(() => {});
    } catch {}

    const batchItems = created.map((e, idx) => ({
      id: e.id,
      data: { ...e, sortIndex: startIdx + idx },
    }));
    atomicBatchSet('expenses', batchItems).catch((err) => {
      console.warn('Firestore copyExpensesToMonth batch warning:', err);
    });

    return created;
  },

  updateExpense(id: string, updates: Partial<ExpenseItem>): void {
    this.markExpensesInitialized();
    const expenses = this.getExpenses();
    const targetIndex = expenses.findIndex((e) => e.id === id);
    const existingItem = targetIndex >= 0 ? expenses[targetIndex] : null;
    const updatedTarget: ExpenseItem | null = existingItem
      ? {
          ...existingItem,
          ...updates,
          price: updates.price !== undefined ? Number(updates.price) || 0 : Number(existingItem.price) || 0,
        }
      : null;
    const updated =
      updatedTarget && targetIndex >= 0
        ? expenses.map((e, idx) => (idx === targetIndex ? updatedTarget : e))
        : expenses;

    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(updated));
      idbSet(STORAGE_KEY_EXPENSES, updated).catch(() => {});
    } catch {}

    const cleanId = sanitizeFirestoreId(id);
    const payload: Record<string, any> = updatedTarget
      ? { ...updatedTarget, sortIndex: targetIndex }
      : { ...updates };

    setDoc(doc(db, 'expenses', cleanId), cleanFirestoreDoc(payload), { merge: true }).catch((err) => {
      console.warn('Firestore updateExpense failed:', err);
      if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
        handleFirestoreError(err, OperationType.UPDATE, `expenses/${cleanId}`);
      }
    });
  },

  deleteExpense(id: string): void {
    this.markExpensesInitialized();
    const expenses = this.getExpenses();
    const filtered = expenses.filter((e) => e.id !== id);

    try {
      localStorage.setItem(STORAGE_KEY_EXPENSES, JSON.stringify(filtered));
      idbSet(STORAGE_KEY_EXPENSES, filtered).catch(() => {});
    } catch {}

    const cleanId = sanitizeFirestoreId(id);
    deleteDoc(doc(db, 'expenses', cleanId)).catch((err) => {
      console.warn('Firestore deleteExpense failed:', err);
      if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
        handleFirestoreError(err, OperationType.DELETE, `expenses/${cleanId}`);
      }
    });
  },

  // Calculate standard financial stats using Table3_11 exact formulas
  calculateReportStats(rows: DailyReportRow[], expenses: ExpenseItem[]) {
    // 1. Total Cost: =SUMIFS(C:C, B:B, V1), where V1 = "Product"
    const totalCost = rows
      .filter((r) => r.category.trim().toLowerCase() === 'product')
      .reduce((sum, r) => sum + (Number(r.buyIn) || 0), 0);

    // 2. Total Price: =SUMIFS(E:E, B:B, W1) + SUMIFS(D:D, B:B, V1), W1="Steam offline", V1="Product"
    const steamOfflineProfit = rows
      .filter((r) => r.category.trim().toLowerCase().includes('steam'))
      .reduce((sum, r) => sum + (Number(r.profit) || 0), 0);

    const productSellOut = rows
      .filter((r) => r.category.trim().toLowerCase() === 'product')
      .reduce((sum, r) => sum + (Number(r.sellOut) || 0), 0);

    const accountProfit = rows
      .filter((r) => r.category.trim().toLowerCase().includes('account'))
      .reduce((sum, r) => sum + (Number(r.profit) || 0), 0);

    const totalPrice = steamOfflineProfit + productSellOut + accountProfit;

    // 3. Total Profit: =SUM(E:E)
    const totalProfit = rows.reduce((sum, r) => sum + (Number(r.profit) || 0), 0);

    // 4. Total Expense: =SUM(R:R)
    const totalExpense = expenses.reduce((sum, e) => sum + (Number(e.price) || 0), 0);

    // 5. Total Profit After Expense: =U3 - U5 (TotalPrice - TotalExpense)
    const totalProfitAfterExpense = totalPrice - totalExpense;

    return {
      totalRows: rows.length,
      totalCost,
      totalPrice,
      totalProfit,
      totalExpense,
      totalProfitAfterExpense,
    };
  },

  // Financial Report Transfer & Savings Balances (/settings/reportSavings)
  getReportSavings(): ReportSavingsConfig {
    try {
      const data = localStorage.getItem(STORAGE_KEY_REPORT_SAVINGS);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object') {
          return normalizeReportSavings(parsed);
        }
      }
    } catch (e) {
      console.error('Error reading report savings', e);
    }
    return normalizeReportSavings(DEFAULT_REPORT_SAVINGS);
  },

  saveReportSavings(config: ReportSavingsConfig): void {
    const normalized = normalizeReportSavings({
      ...config,
      updatedAt: new Date().toISOString(),
    });
    try {
      localStorage.setItem(STORAGE_KEY_REPORT_SAVINGS, JSON.stringify(normalized));
      idbSet(STORAGE_KEY_REPORT_SAVINGS, normalized).catch(() => {});
      setDoc(doc(db, 'settings', 'reportSavings'), cleanFirestoreDoc(normalized), { merge: true }).catch((err) => {
        console.warn('Firestore saveReportSavings warning:', err);
        if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
          handleFirestoreError(err, OperationType.WRITE, 'settings/reportSavings');
        }
      });
    } catch (e) {
      console.error('Failed to save report savings', e);
    }
  },

  subscribeToReportSavings(callback: (config: ReportSavingsConfig) => void): () => void {
    try {
      const docRef = doc(db, 'settings', 'reportSavings');
      const unsubscribe = onSnapshot(
        docRef,
        (snapshot) => {
          if (snapshot.exists()) {
            const rawData = snapshot.data();
            const merged = normalizeReportSavings(rawData);
            if (rawData?.baseMonthKey === '2026-12') {
              setDoc(docRef, cleanFirestoreDoc(merged), { merge: true }).catch(() => {});
            }
            try {
              localStorage.setItem(STORAGE_KEY_REPORT_SAVINGS, JSON.stringify(merged));
              idbSet(STORAGE_KEY_REPORT_SAVINGS, merged).catch(() => {});
            } catch {}
            callback(merged);
          } else {
            const current = this.getReportSavings();
            setDoc(docRef, cleanFirestoreDoc(current), { merge: true }).catch(() => {});
          }
        },
        (error) => {
          console.warn('Firestore reportSavings listener warning:', error);
          if (error instanceof Error && error.message.toLowerCase().includes('permission')) {
            handleFirestoreError(error, OperationType.GET, 'settings/reportSavings');
          }
        }
      );
      return unsubscribe;
    } catch {
      return () => {};
    }
  },

  // Steam Online Auto-Update Config & Sync (/settings/steamOnlineSync)
  getSteamOnlineSyncConfig(): SteamOnlineAutoSyncConfig {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_STEAM_ONLINE_SYNC);
      if (raw) {
        return normalizeSteamOnlineSyncConfig(JSON.parse(raw));
      }
    } catch (e) {
      console.warn('Error reading steamOnlineSync config', e);
    }
    return normalizeSteamOnlineSyncConfig(DEFAULT_STEAM_ONLINE_SYNC_CONFIG);
  },

  saveSteamOnlineSyncConfig(config: SteamOnlineAutoSyncConfig): SteamOnlineAutoSyncConfig {
    const normalized = normalizeSteamOnlineSyncConfig({
      ...config,
      updatedAt: new Date().toISOString(),
    });
    try {
      localStorage.setItem(STORAGE_KEY_STEAM_ONLINE_SYNC, JSON.stringify(normalized));
      idbSet(STORAGE_KEY_STEAM_ONLINE_SYNC, normalized).catch(() => {});
      setDoc(doc(db, 'settings', 'steamOnlineSync'), cleanFirestoreDoc(normalized), { merge: true }).catch(
        (err) => {
          console.warn('Firestore saveSteamOnlineSyncConfig warning:', err);
          if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
            handleFirestoreError(err, OperationType.WRITE, 'settings/steamOnlineSync');
          }
        }
      );
    } catch (e) {
      console.error('Failed to save steamOnlineSync config', e);
    }
    return normalized;
  },

  subscribeToSteamOnlineSyncConfig(
    callback: (config: SteamOnlineAutoSyncConfig) => void
  ): () => void {
    try {
      const docRef = doc(db, 'settings', 'steamOnlineSync');
      const unsubscribe = onSnapshot(
        docRef,
        (snapshot) => {
          if (snapshot.exists()) {
            const merged = normalizeSteamOnlineSyncConfig(snapshot.data());
            try {
              localStorage.setItem(STORAGE_KEY_STEAM_ONLINE_SYNC, JSON.stringify(merged));
              idbSet(STORAGE_KEY_STEAM_ONLINE_SYNC, merged).catch(() => {});
            } catch {}
            callback(merged);
          } else {
            const current = this.getSteamOnlineSyncConfig();
            setDoc(docRef, cleanFirestoreDoc(current), { merge: true }).catch(() => {});
          }
        },
        (error) => {
          console.warn('Firestore steamOnlineSync listener warning:', error);
          if (error instanceof Error && error.message.toLowerCase().includes('permission')) {
            handleFirestoreError(error, OperationType.GET, 'settings/steamOnlineSync');
          }
        }
      );
      return unsubscribe;
    } catch {
      return () => {};
    }
  },

  async syncSteamOnlineGames(options?: {
    force?: boolean;
    source?: SteamOnlineSyncSource;
    limit?: number;
    defaultPriceUsd?: number;
  }): Promise<{
    skipped?: boolean;
    addedCount: number;
    addedGames: Game[];
    feedGames?: Array<{
      appId: number;
      name: string;
      genre: string;
      img: string;
      steamPriceUsd: number;
      releaseDate?: string;
      steamUrl?: string;
      status: 'added' | 'exists' | 'skipped';
    }>;
    config: SteamOnlineAutoSyncConfig;
    error?: string;
  }> {
    if (inFlightSteamOnlineSync) {
      return inFlightSteamOnlineSync;
    }

    const runner = async () => {
      const currentConfig = this.getSteamOnlineSyncConfig();
      const force = Boolean(options?.force);

      if (!force && !currentConfig.enabled) {
        return { skipped: true, addedCount: 0, addedGames: [], config: currentConfig };
      }

      const intervalMs = Math.max(1, currentConfig.intervalHours || 1) * 60 * 60 * 1000;
      const now = Date.now();
      if (!force && currentConfig.lastSyncAt && now - currentConfig.lastSyncAt < intervalMs) {
        return { skipped: true, addedCount: 0, addedGames: [], config: currentConfig };
      }

      const activeSource = options?.source || currentConfig.source || 'popular_new_online';
      const activeLimit = options?.limit || currentConfig.maxGamesPerSync || 20;
      const activePrice =
        options?.defaultPriceUsd !== undefined
          ? options.defaultPriceUsd
          : currentConfig.defaultPriceUsd;

      try {
        const feed = await fetchSteamOnlineFeed({
          source: activeSource,
          limit: activeLimit,
          refresh: force,
        });

        const existingGames = this.getGames();
        const existingOnlineIds = new Set<string>();
        const existingOnlineAppIds = new Set<number>();
        const existingOnlineNames = new Set<string>();

        for (const g of existingGames) {
          existingOnlineIds.add(g.id);
          const lowerTag = (g.tag || '').toLowerCase();
          if (lowerTag.includes('steam') && lowerTag.includes('online')) {
            existingOnlineNames.add(g.name.trim().toLowerCase());
            if (g.steamAppId) existingOnlineAppIds.add(g.steamAppId);
            const linkAppId = extractSteamAppId(g.link);
            if (linkAppId) existingOnlineAppIds.add(linkAppId);
            if (g.id.startsWith('steam_online_')) {
              const idNum = Number(g.id.replace('steam_online_', ''));
              if (Number.isFinite(idNum) && idNum > 0) existingOnlineAppIds.add(idNum);
            }
          }
        }

        const deletedSet = new Set<number>(currentConfig.deletedAppIds || []);
        const newGamesToCreate: (Omit<Game, 'id'> & { id: string })[] = [];
        const feedGamesSummary: Array<{
          appId: number;
          name: string;
          genre: string;
          img: string;
          steamPriceUsd: number;
          releaseDate?: string;
          steamUrl?: string;
          status: 'added' | 'exists' | 'skipped';
        }> = [];

        for (const item of feed.games) {
          // Paid games $20+ only — never add free or under-$20 games
          if (item.isFree || !item.steamPriceUsd || item.steamPriceUsd < 20) {
            continue;
          }
          const deterministicId = `steam_online_${item.appId}`;
          const normName = item.name.trim().toLowerCase();
          if (deletedSet.has(item.appId)) {
            feedGamesSummary.push({
              appId: item.appId,
              name: item.name,
              genre: item.genre,
              img: item.img,
              steamPriceUsd: item.steamPriceUsd,
              releaseDate: item.releaseDate,
              steamUrl: item.steamUrl,
              status: 'skipped',
            });
            continue;
          }
          if (
            existingOnlineIds.has(deterministicId) ||
            existingOnlineAppIds.has(item.appId) ||
            existingOnlineNames.has(normName)
          ) {
            // Backfill official Steam price onto already-synced Steam Online games if missing or updated
            const existingMatch = existingGames.find((g) => {
              const lowerTag = (g.tag || '').toLowerCase();
              const isOnlineTag = lowerTag.includes('steam') && lowerTag.includes('online');
              return (
                g.id === deterministicId ||
                (isOnlineTag &&
                  (g.steamAppId === item.appId ||
                    extractSteamAppId(g.link) === item.appId ||
                    g.name.trim().toLowerCase() === normName))
              );
            });
            const nextGenre =
              item.genre && item.genre !== 'Steam Game'
                ? item.genre.trim().slice(0, 100)
                : existingMatch?.genre;
            if (
              existingMatch &&
              (existingMatch.steamPriceUsd !== item.steamPriceUsd ||
                (nextGenre && existingMatch.genre !== nextGenre))
            ) {
              this.updateGame({
                ...existingMatch,
                steamAppId: existingMatch.steamAppId || item.appId,
                steamPriceUsd: item.steamPriceUsd,
                genre: nextGenre || existingMatch.genre,
              });
            }
            feedGamesSummary.push({
              appId: item.appId,
              name: item.name,
              genre: item.genre,
              img: item.img,
              steamPriceUsd: item.steamPriceUsd,
              releaseDate: item.releaseDate,
              steamUrl: item.steamUrl,
              status: 'exists',
            });
            continue;
          }

          const safeName = item.name.trim().slice(0, 300);
          const safeGenre = (item.genre || 'Steam Game').trim().slice(0, 100);
          const safeImg = (item.img || '').trim();
          if (!safeName || !safeGenre || !safeImg) continue;

          feedGamesSummary.push({
            appId: item.appId,
            name: safeName,
            genre: safeGenre,
            img: safeImg,
            steamPriceUsd: item.steamPriceUsd,
            releaseDate: item.releaseDate,
            steamUrl: item.steamUrl,
            status: 'added',
          });

          newGamesToCreate.push({
            id: deterministicId,
            name: safeName,
            tag: 'Steam Online',
            genre: safeGenre,
            img: safeImg,
            link: item.steamUrl,
            steamAppId: item.appId,
            steamPriceUsd: item.steamPriceUsd,
            price: activePrice,
            costPrice: 0,
            createdAt: new Date().toISOString(),
          });
        }

        let addedGames: Game[] = [];
        if (newGamesToCreate.length > 0) {
          addedGames = this.addMultipleGames(newGamesToCreate);
        }

        const updatedConfig = this.saveSteamOnlineSyncConfig({
          ...currentConfig,
          source: activeSource,
          maxGamesPerSync: activeLimit,
          defaultPriceUsd: activePrice,
          lastSyncAt: Date.now(),
          lastSyncedCount: addedGames.length,
          lastSyncStatus: 'success',
          lastSyncMessage:
            addedGames.length > 0
              ? `Added ${addedGames.length} new $20+ game(s) from store.steampowered.com`
              : `Up to date with store.steampowered.com (${feed.games.length} checked)`,
        });

        return {
          addedCount: addedGames.length,
          addedGames,
          feedGames: feedGamesSummary,
          config: updatedConfig,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Steam Online sync failed';
        const errorConfig = this.saveSteamOnlineSyncConfig({
          ...currentConfig,
          lastSyncStatus: 'error',
          lastSyncMessage: message,
        });
        return {
          addedCount: 0,
          addedGames: [],
          config: errorConfig,
          error: message,
        };
      }
    };

    inFlightSteamOnlineSync = runner().finally(() => {
      inFlightSteamOnlineSync = null;
    });
    return inFlightSteamOnlineSync;
  },

  uploadSteamFeedGamesToOnline(
    items: Array<{
      appId: number;
      name: string;
      genre: string;
      img: string;
      steamPriceUsd: number;
      releaseDate?: string;
      steamUrl?: string;
    }>,
    options?: { defaultPriceUsd?: number }
  ): { addedCount: number; updatedCount: number; games: Game[] } {
    const currentConfig = this.getSteamOnlineSyncConfig();
    const activePrice =
      options?.defaultPriceUsd !== undefined
        ? options.defaultPriceUsd
        : currentConfig.defaultPriceUsd;

    const existingGames = this.getGames();
    const toCreate: (Omit<Game, 'id'> & { id: string })[] = [];
    let updatedCount = 0;
    const uploadedAppIds = new Set<number>();

    for (const item of items) {
      const safeName = (item.name || '').trim().slice(0, 300);
      const safeGenre = (item.genre || 'Steam Game').trim().slice(0, 100);
      const safeImg = (item.img || '').trim();
      if (!safeName || !safeGenre || !safeImg) continue;

      uploadedAppIds.add(item.appId);
      const deterministicId = `steam_online_${item.appId}`;
      const normName = safeName.toLowerCase();
      const steamUrl = item.steamUrl || `https://store.steampowered.com/app/${item.appId}/`;

      const existingMatch = existingGames.find((g) => {
        const lowerTag = (g.tag || '').toLowerCase();
        const isOnlineTag = lowerTag.includes('steam') && lowerTag.includes('online');
        return (
          g.id === deterministicId ||
          (isOnlineTag &&
            (g.steamAppId === item.appId ||
              extractSteamAppId(g.link) === item.appId ||
              g.name.trim().toLowerCase() === normName))
        );
      });

      if (existingMatch) {
        this.updateGame({
          ...existingMatch,
          name: safeName,
          tag: 'Steam Online',
          genre: safeGenre,
          img: safeImg,
          link: steamUrl,
          steamAppId: item.appId,
          steamPriceUsd: item.steamPriceUsd,
          // Strictly preserve existing Admin description; never overwrite with Steam description
          description: existingMatch.description,
          ...(activePrice !== undefined ? { price: activePrice } : {}),
        });
        updatedCount++;
      } else {
        toCreate.push({
          id: deterministicId,
          name: safeName,
          tag: 'Steam Online',
          genre: safeGenre,
          img: safeImg,
          link: steamUrl,
          steamAppId: item.appId,
          steamPriceUsd: item.steamPriceUsd,
          price: activePrice,
          costPrice: 0,
          createdAt: new Date().toISOString(),
        });
      }
    }

    let createdGames: Game[] = [];
    if (toCreate.length > 0) {
      createdGames = this.addMultipleGames(toCreate);
    }

    if (uploadedAppIds.size > 0 && (currentConfig.deletedAppIds?.length || 0) > 0) {
      const nextDeleted = (currentConfig.deletedAppIds || []).filter((id) => !uploadedAppIds.has(id));
      if (nextDeleted.length !== (currentConfig.deletedAppIds || []).length) {
        this.saveSteamOnlineSyncConfig({
          ...currentConfig,
          deletedAppIds: nextDeleted,
        });
      }
    }

    return {
      addedCount: createdGames.length,
      updatedCount,
      games: this.getGames(),
    };
  },

  async backfillSteamOnlinePrices(): Promise<number> {
    const games = this.getGames();
    const targets = games.filter((g) => {
      const lower = (g.tag || '').toLowerCase();
      return lower.includes('steam') && lower.includes('online') && !g.steamPriceUsd;
    });
    if (targets.length === 0) return 0;

    try {
      const resolvedByTargetId = new Map<string, { steamPriceUsd: number; appId?: number }>();

      // 1. Fast match from Steam Online feed first
      try {
        const cfg = this.getSteamOnlineSyncConfig();
        const feed = await fetchSteamOnlineFeed({
          source: cfg.source || 'popular_new_online',
          limit: Math.max(30, cfg.maxGamesPerSync || 30),
          refresh: false,
        });
        const byAppId = new Map<number, number>();
        const byName = new Map<string, number>();
        for (const f of feed.games) {
          if (typeof f.steamPriceUsd === 'number' && f.steamPriceUsd > 0) {
            byAppId.set(f.appId, f.steamPriceUsd);
            byName.set(f.name.trim().toLowerCase(), f.steamPriceUsd);
          }
        }
        for (const t of targets) {
          const appId =
            t.steamAppId ||
            (t.id.startsWith('steam_online_') ? Number(t.id.replace('steam_online_', '')) : null) ||
            extractSteamAppId(t.link);
          const foundPrice =
            (appId ? byAppId.get(appId) : undefined) ?? byName.get(t.name.trim().toLowerCase());
          if (foundPrice && foundPrice > 0) {
            resolvedByTargetId.set(t.id, {
              steamPriceUsd: foundPrice,
              appId: appId ?? undefined,
            });
          }
        }
      } catch {
        // Fallback to direct Steam batch lookup below
      }

      // 2. Direct Steam Store lookup for any remaining targets (e.g. manual Steam Online games like GTA V Enhanced)
      const unresolved = targets.filter((t) => !resolvedByTargetId.has(t.id));
      if (unresolved.length > 0) {
        const batchPrices = await fetchSteamPricesBatch(
          unresolved.map((t) => ({
            id: t.id,
            name: t.name,
            link: t.link,
            steamAppId: t.steamAppId,
          }))
        );
        for (const t of unresolved) {
          const hit = batchPrices[t.id];
          if (hit && typeof hit.steamPriceUsd === 'number' && hit.steamPriceUsd > 0) {
            resolvedByTargetId.set(t.id, {
              steamPriceUsd: hit.steamPriceUsd,
              appId: hit.appId,
            });
          }
        }
      }

      let patched = 0;
      const latestGamesById = new Map(this.getGames().map((g) => [g.id, g]));
      for (const t of targets) {
        const resolved = resolvedByTargetId.get(t.id);
        if (resolved && resolved.steamPriceUsd > 0) {
          const latest = latestGamesById.get(t.id) || t;
          this.updateGame({
            ...latest,
            steamAppId: latest.steamAppId || resolved.appId,
            steamPriceUsd: resolved.steamPriceUsd,
          });
          patched++;
        }
      }
      return patched;
    } catch {
      return 0;
    }
  },

  // Real-time Cloud Listener for Version History Snapshots
  subscribeToVersionHistory(callback: (history: ReportVersionSnapshot[]) => void): () => void {
    const collRef = collection(db, 'versionHistory');
    const unsubscribe = onSnapshot(
      collRef,
      (snapshot) => {
        if (!snapshot.empty) {
          const cloudVersions: ReportVersionSnapshot[] = [];
          snapshot.forEach((docSnap) => {
            cloudVersions.push(docSnap.data() as ReportVersionSnapshot);
          });
          cloudVersions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
          const trimmed = cloudVersions.slice(0, 35);
          try {
            localStorage.setItem(STORAGE_KEY_VERSION_HISTORY, JSON.stringify(trimmed));
          } catch {}
          callback(trimmed);
        }
      },
      (error) => {
        console.warn('Firestore versionHistory listener error:', error);
        handleFirestoreError(error, OperationType.GET, 'versionHistory');
      }
    );
    return unsubscribe;
  },

  // Version History Management
  getVersionHistory(): ReportVersionSnapshot[] {
    try {
      const data = localStorage.getItem(STORAGE_KEY_VERSION_HISTORY);
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (e) {
      console.error('Failed to load version history', e);
    }
    // Initialize baseline snapshot if empty
    const baselineRows = this.getReportRows();
    const baselineExpenses = this.getExpenses();
    const baselineStats = this.calculateReportStats(baselineRows, baselineExpenses);
    const initialVersion: ReportVersionSnapshot = {
      id: 'ver_baseline_init',
      versionName: 'v1.0 - Initial Baseline Snapshot',
      timestamp: new Date().toISOString(),
      formattedDate: new Date().toLocaleString('en-US', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
      author: 'System Baseline',
      notes: 'Initial ledger state with seeded Table3_11 records & POS live link',
      triggerType: 'manual_snapshot',
      stats: baselineStats,
      rows: baselineRows,
      expenses: baselineExpenses,
    };
    this.saveVersionHistory([initialVersion]);
    return [initialVersion];
  },

  saveVersionHistory(history: ReportVersionSnapshot[]): void {
    try {
      // Keep up to 35 snapshots to maintain lightweight snappy performance
      const trimmed = history.slice(0, 35);
      localStorage.setItem(STORAGE_KEY_VERSION_HISTORY, JSON.stringify(trimmed));
      trimmed.forEach((v) => {
        setDoc(doc(db, 'versionHistory', v.id), cleanFirestoreDoc(v)).catch(() => {});
      });
    } catch (e) {
      console.error('Failed to save version history', e);
    }
  },

  createVersionSnapshot(
    versionName: string,
    triggerType: 'pos_sale' | 'ledger_edit' | 'manual_snapshot' | 'expense_change' | 'restore' = 'manual_snapshot',
    author: string = 'Admin',
    notes?: string
  ): ReportVersionSnapshot {
    const currentRows = this.getReportRows();
    const currentExpenses = this.getExpenses();
    const stats = this.calculateReportStats(currentRows, currentExpenses);

    const now = new Date();
    const formattedDate = now.toLocaleString('en-US', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    const newSnapshot: ReportVersionSnapshot = {
      id: `ver_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      versionName,
      timestamp: now.toISOString(),
      formattedDate,
      author,
      notes: notes || `Snapshot captured automatically on ${triggerType.replace('_', ' ')}`,
      triggerType,
      stats,
      rows: JSON.parse(JSON.stringify(currentRows)),
      expenses: JSON.parse(JSON.stringify(currentExpenses)),
    };

    const currentHistory = this.getVersionHistory();
    const updatedHistory = [newSnapshot, ...currentHistory];
    this.saveVersionHistory(updatedHistory);

    try {
      setDoc(doc(db, 'versionHistory', newSnapshot.id), cleanFirestoreDoc(newSnapshot)).catch(() => {});
    } catch {}

    return newSnapshot;
  },

  restoreVersionSnapshot(versionId: string, restoredBy: string = 'Admin'): { success: boolean; error?: string } {
    try {
      const history = this.getVersionHistory();
      const target = history.find((v) => v.id === versionId);
      if (!target) {
        return { success: false, error: 'Version snapshot not found' };
      }

      // Safety: create a pre-restore backup before overwriting
      this.createVersionSnapshot(
        `Pre-Restore Safety Backup (Before ${target.versionName})`,
        'restore',
        restoredBy,
        `Automatic safety point saved before rolling back to ${target.formattedDate}`
      );

      // Restore data
      this.saveReportRows(JSON.parse(JSON.stringify(target.rows)));
      this.saveExpenses(JSON.parse(JSON.stringify(target.expenses)));

      // Add a restoration milestone
      this.createVersionSnapshot(
        `Restored to: ${target.versionName}`,
        'restore',
        restoredBy,
        `Ledger state reverted to snapshot from ${target.formattedDate}`
      );

      return { success: true };
    } catch (e: any) {
      console.error('Failed to restore version snapshot', e);
      return { success: false, error: e?.message || 'Restore failed' };
    }
  },

  deleteVersionSnapshot(versionId: string): void {
    const history = this.getVersionHistory();
    const filtered = history.filter((v) => v.id !== versionId);
    this.saveVersionHistory(filtered);
    deleteDoc(doc(db, 'versionHistory', versionId)).catch(() => {});
  },

  clearVersionHistory(): void {
    try {
      const history = this.getVersionHistory();
      localStorage.removeItem(STORAGE_KEY_VERSION_HISTORY);
      history.forEach((v) => {
        deleteDoc(doc(db, 'versionHistory', v.id)).catch(() => {});
      });
    } catch (e) {
      console.error('Failed to clear version history', e);
    }
  },

  // Merge Catalog between Google AI Studio & Netlify
  mergeCatalog(incomingGames: Game[]): Game[] {
    const existing = this.getGames();
    const existingIds = new Set(existing.map((g) => g.id));
    const existingKeys = new Set(existing.map((g) => getGameDedupeKey(g)));

    const newToAdd: Game[] = [];
    incomingGames.forEach((incoming) => {
      if (!incoming || !incoming.name) return;
      const key = getGameDedupeKey(incoming);
      if (!existingIds.has(incoming.id) && !existingKeys.has(key)) {
        existingIds.add(incoming.id);
        existingKeys.add(key);
        newToAdd.push({
          ...incoming,
          id: sanitizeFirestoreId(incoming.id),
        });
      }
    });

    if (newToAdd.length > 0) {
      return this.addMultipleGames(newToAdd);
    }

    return existing;
  },

  // Export / Import
  exportBackup(): string {
    const payload = {
      version: '1.4',
      exportDate: new Date().toISOString(),
      games: this.getGames(),
      settings: this.getSettings(),
      posSales: this.getSales(),
      reportRows: this.getReportRows(),
      expenses: this.getExpenses(),
      reportSavings: this.getReportSavings(),
      steamOnlineSync: this.getSteamOnlineSyncConfig(),
      versionHistory: this.getVersionHistory(),
    };
    return JSON.stringify(payload, null, 2);
  },

  importBackup(jsonString: string): { success: boolean; count?: number; error?: string } {
    try {
      const parsed = JSON.parse(jsonString);
      const incomingList = Array.isArray(parsed) ? parsed : parsed.games;
      if (Array.isArray(incomingList)) {
        const merged = this.mergeCatalog(incomingList);
        if (parsed.settings) {
          this.saveSettings(parsed.settings);
        }
        if (Array.isArray(parsed.posSales)) {
          const currentSales = this.getSales();
          const combinedSales = [...parsed.posSales, ...currentSales].filter(
            (sale, index, self) => index === self.findIndex((s) => s.id === sale.id)
          );
          localStorage.setItem(STORAGE_KEY_POS_SALES, JSON.stringify(combinedSales));
        }
        if (Array.isArray(parsed.reportRows)) {
          this.saveReportRows(parsed.reportRows);
        }
        if (Array.isArray(parsed.expenses)) {
          this.saveExpenses(parsed.expenses);
        }
        if (parsed.reportSavings) {
          this.saveReportSavings(parsed.reportSavings);
        }
        if (parsed.steamOnlineSync) {
          this.saveSteamOnlineSyncConfig(parsed.steamOnlineSync);
        }
        if (Array.isArray(parsed.versionHistory)) {
          this.saveVersionHistory(parsed.versionHistory);
        }
        return { success: true, count: merged.length };
      }
      return { success: false, error: 'Invalid backup format. Missing games array.' };
    } catch (e: any) {
      return { success: false, error: e.message || 'Failed to parse JSON file' };
    }
  },

  getFinancialTextSize(): 'sm' | 'md' | 'lg' | 'xl' {
    try {
      const val = localStorage.getItem('kanigame_financial_text_size_v1');
      if (val === 'sm' || val === 'md' || val === 'lg' || val === 'xl') return val;
    } catch (e) {
      // Ignore storage errors
    }
    return 'md';
  },

  setFinancialTextSize(size: 'sm' | 'md' | 'lg' | 'xl'): void {
    try {
      localStorage.setItem('kanigame_financial_text_size_v1', size);
    } catch (e) {
      // Ignore storage errors
    }
  },

  // 1-Click Codebase Sync between Google AI Studio and Netlify
  syncWithCodebase(): { addedCount: number; totalGames: number } {
    const current = this.getGames();
    const missingFromCodebase = this.getMissingFromCodebase(current);

    if (missingFromCodebase.length > 0) {
      const merged = [...current, ...missingFromCodebase];
      this.saveGames(merged);
      const batchItems = missingFromCodebase.map((g) => ({
        id: g.id,
        data: prepareGameForFirestore(g),
      }));
      atomicBatchSet('games', batchItems).catch((err) => {
        console.warn('Firestore syncWithCodebase push failed:', err);
      });
      return { addedCount: missingFromCodebase.length, totalGames: merged.length };
    }

    return { addedCount: 0, totalGames: current.length };
  },

  // Export current catalog as TypeScript code ready for git/src/data/initialGames.ts
  exportCatalogAsCode(): string {
    const games = this.getGames();
    return `import { Game } from "../types/game";\n\nexport const ALL_INITIAL_GAMES: Game[] = ${JSON.stringify(games, null, 2)};\n`;
  },

  // Download initialGames.ts file for committing to GitHub
  downloadCatalogCode(): void {
    const code = this.exportCatalogAsCode();
    const blob = new Blob([code], { type: 'text/typescript;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'initialGames.ts';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  },

  // Download catalog JSON for quick import/export
  downloadCatalogJson(): void {
    const games = this.getGames();
    const blob = new Blob([JSON.stringify(games, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kanigame_catalog_${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  },
};

