export interface SteamSpecItem {
  label: string;
  value: string;
}

export interface SteamRequirementBlock {
  items: SteamSpecItem[];
  notes: string[];
}

export interface SteamSpecData {
  appId: number;
  matchedName: string;
  steamUrl: string;
  coverImage: string;
  genres: string[];
  primaryGenre: string;
  developers: string[];
  publishers: string[];
  releaseDate: string;
  minimum: SteamRequirementBlock;
  recommended: SteamRequirementBlock;
  fetchedAt: number;
}

export interface Game {
  id: string;
  name: string;
  tag: string;
  img: string;
  genre: string;
  link?: string;
  telegramPostUrl?: string; // Optional public Telegram post URL (t.me/channel/123) for video embed
  description?: string;
  createdAt?: string;
  price?: number; // Price in USD ($), e.g. 2.50, 0 for free
  barcode?: string; // Optional SKU or Barcode for POS scanning
  stock?: number; // Stock count or undefined for unlimited digital
  costPrice?: number; // Cost price for profit margins
  steamSpec?: SteamSpecData; // Saved PC System Requirements synced from Steam
  skipSteamLink?: boolean; // When true, do not auto-link or auto-fetch Steam Store data by game name
  steamAppId?: number; // Steam Store App ID when synced or linked from Steam
  steamPriceUsd?: number; // Original Steam Store USD price (used for Steam Online pricing & discount)
  discountPercent?: number; // Optional per-game discount % override (0-95)
}

export type SteamOnlineSyncSource = 'popular_new_online' | 'new_releases_online' | 'top_sellers_online';

export interface SteamOnlineFeedItem {
  appId: number;
  name: string;
  genre: string;
  img: string;
  steamUrl: string;
  releaseDate?: string;
  steamPriceUsd?: number;
  isFree?: boolean;
}

export interface SteamOnlineAutoSyncConfig {
  enabled: boolean;
  source: SteamOnlineSyncSource;
  intervalHours: number;
  maxGamesPerSync: number;
  defaultPriceUsd?: number;
  discountPercent?: number; // Global discount % for Steam Online games (0 - 95)
  deletedAppIds?: number[];
  lastSyncAt?: number;
  lastSyncedCount?: number;
  lastSyncStatus?: 'idle' | 'syncing' | 'success' | 'error';
  lastSyncMessage?: string;
  updatedAt?: string;
}

export type GameTab = 'steam' | 'steam-online' | 'free-game' | 'free' | 'product' | 'contact' | 'all';

export type AppViewMode = 'store' | 'pos' | 'admin';

export type ReportCategory = 'Product' | 'Steam offline' | 'Account' | string;

export interface DailyReportRow {
  id: string;
  gameName: string;
  category: ReportCategory;
  buyIn: number; // Cost price (auto = 0, but user can input)
  sellOut: number; // Selling price
  profit: number; // sellOut - buyIn
  date: string; // e.g. "1-Nov-2026"
  monthKey?: string; // e.g. "2026-11" or "2026-12" - binds row to a dedicated monthly sheet tab
  source?: 'pos' | 'manual';
  posSaleId?: string;
  receiptNo?: string;
  quantity?: number;
}

export interface ExpenseItem {
  id: string;
  name: string;
  price: number;
  monthKey?: string; // e.g. "2026-11" or "2026-12" - binds expense item to a dedicated monthly sheet tab
}

export interface MonthlyTransferEntry {
  transferToSave: number;
  transferToSaveD: number;
  updatedAt?: string;
}

export interface ReportSavingsConfig {
  transferToSave: number;
  transferToSaveD: number;
  prevSave: number; // Base Save before baseMonthKey (default 5565)
  prevSaveD: number; // Base Save D before baseMonthKey (default 1435)
  baseMonthKey?: string; // e.g. "2026-11"
  monthlyTransfers?: Record<string, MonthlyTransferEntry>; // keyed by "YYYY-MM"
  updatedAt?: string;
}

export interface ReportVersionSnapshot {
  id: string;
  versionName: string;
  timestamp: string;
  formattedDate: string;
  author: string;
  notes?: string;
  triggerType: 'pos_sale' | 'ledger_edit' | 'manual_snapshot' | 'expense_change' | 'restore';
  stats: {
    totalRows: number;
    totalCost: number;
    totalPrice: number;
    totalProfit: number;
    totalExpense: number;
    totalProfitAfterExpense: number;
  };
  rows: DailyReportRow[];
  expenses: ExpenseItem[];
}

export interface POSCartItem {
  game: Game;
  quantity: number;
  unitPrice: number;
  discountPercent?: number;
  note?: string;
}

export interface POSSaleRecord {
  id: string;
  receiptNo: string;
  date: string;
  items: {
    id: string;
    name: string;
    tag: string;
    genre: string;
    unitPrice: number;
    costPrice?: number;
    quantity: number;
    subtotal: number;
    description?: string;
  }[];
  subtotalUsd: number;
  discountPercent: number;
  discountAmountUsd: number;
  taxPercent: number;
  taxAmountUsd: number;
  totalUsd: number;
  totalKhr: number;
  exchangeRate: number; // e.g. 4100 KHR per USD
  paymentMethod: 'cash' | 'aba_khqr' | 'telegram' | 'card' | 'bakong_khqr';
  bankRef?: string;
  cashTenderedUsd?: number;
  cashTenderedKhr?: number;
  changeReturnedUsd?: number;
  changeReturnedKhr?: number;
  customerName?: string;
  customerPhone?: string;
  accountLines?: [string, string, string, string]; // 4 lines of account info (e.g. Account, Password, Guard, Note)
  accountDetailsText?: string; // Formatted 4-line text
  cashierName?: string;
  status: 'completed' | 'refunded';
}

export type CoverCardBadgeColor = 'emerald' | 'orange' | 'fuchsia' | 'rose' | 'cyan' | 'purple';

export interface CoverCard {
  id: string;
  title: string;
  subtitle?: string;
  image: string;
  topPrefix?: string;     // Blue slanted tag e.g. 'Up to'
  topHighlight?: string;  // Orange slanted tag e.g. '-50%' or '$5.00'
  badgeText?: string;     // Label badge e.g. 'NEW', 'BESTSELLER', 'PREORDER', 'PROMO'
  badgeColor?: CoverCardBadgeColor;
  price?: number;         // Price in USD e.g. 5.00
}

export interface SteamOnlineCoverSlide {
  id: string;
  mediaType: 'photo' | 'video';
  mediaLayout?: 'side' | 'full';
  mediaUrl: string;
  rightMediaUrl?: string;
  title: string;
  subtitle?: string;
  ctaLabel?: string;
  discountPrefix?: string; // Slanted blue tag e.g. 'Up to'
  discountHighlight?: string; // Slanted orange tag e.g. '-50%'
  showDiscount?: boolean;
}

export interface SiteSettings {
  portalTitle: string;
  portalSubtitle: string;
  heroMainTitle?: string;
  heroBadge: string;
  heroTitle: string;
  heroDescription: string;
  heroMediaType?: 'photo' | 'video';
  heroMediaLayout?: 'side' | 'full';
  heroCoverImage?: string;
  heroCoverRightImage?: string;
  heroCoverVideo?: string;
  telegramAdminHandle: string;
  telegramGroupUrl?: string;
  facebookUrl?: string;
  youtubeUrl?: string;
  googleMapUrl?: string;
  storeAddress?: string;
  storeHours?: string;
  telegramNotePlaceholder: string;
  customMessagePrefix?: string;
  khrExchangeRate?: number; // Default 4100
  posCashierName?: string; // Default 'Kani Cashier'
  qrCodeImage?: string; // ABA KHQR / Bakong payment QR code base64 or URL
  qrCodeLabel?: string; // Label for QR code e.g. 'ABA PAY / KHQR'
  coverCards?: CoverCard[]; // Featured cover promo cards at top of storefront
  steamOnlineCoverSlides?: SteamOnlineCoverSlide[]; // Customizable Steam Online Photo/Video/Text+Discount cover slides
  productCoverSlides?: SteamOnlineCoverSlide[]; // Customizable Product tab Photo/Video/Text cover slides
  externalCoverSlides?: SteamOnlineCoverSlide[]; // Customizable GameថែមExternal tab Photo/Video/Text cover slides
  freeGameCoverSlides?: SteamOnlineCoverSlide[]; // Customizable Free Game tab Photo/Video/Text cover slides
  showSteamOfflinePrice?: boolean; // Toggle showing prices on Steam Offline catalog cards
  showProductPrice?: boolean; // Toggle showing prices on Product catalog cards
}

export type UserRole = 'admin' | 'pos';

export interface UserAccount {
  id: 'admin' | 'pos';
  role: UserRole;
  username: string;
  passwordHash: string;
  displayName: string;
  updatedAt?: string;
}

export interface UserAccountsConfig {
  admin: UserAccount;
  pos: UserAccount;
}

export interface AdminAuth {
  isAuthenticated: boolean;
  username: string;
  role: UserRole;
  displayName?: string;
  token?: string;
  loginTime?: string;
}

