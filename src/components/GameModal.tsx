import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Game } from '../types/game';
import {
  fetchSteamSpec,
  SteamRequirementBlock,
  SteamSpecResponse,
} from '../services/steamService';
import { computeSteamOnlinePricing } from '../utils/pricingUtils';
import { StorageService, isFreeGameTag } from '../services/storageService';
import { renderRichDescription } from './RichDescription';
import { parseVideoEmbedSource, resolveGameTelegramPostUrl, TelegramPostEmbed } from './TelegramPostEmbed';
import {
  analyzePcCompatibilityWithAi,
  comparePcWithGameSpec,
  CPU_PRESETS,
  getEmptyPcSpecs,
  GPU_PRESETS,
  loadSavedPcSpecs,
  PcCompatibilityReport,
  PcOsOption,
  savePcSpecs,
  UserPcSpecs,
} from '../utils/pcSpecChecker';

interface GameModalProps {
  game: Game | null;
  isSelected: boolean;
  onToggleSelect: (game: Game) => void;
  onClose: () => void;
  adminHandle?: string;
  onSendToTelegram?: (game: Game) => void;
  onSelectGenre?: (genre: string) => void;
  onSaveGameSpec?: (game: Game, spec: SteamSpecResponse) => void;
  steamOnlineDiscountPercent?: number;
  showSteamOfflinePrice?: boolean;
  showProductPrice?: boolean;
}

function getHardwareIconClass(label: string): string {
  const lower = label.toLowerCase();
  if (lower === 'os' || lower.includes('operating')) return 'fa-brands fa-windows';
  if (lower === 'processor' || lower.includes('cpu')) return 'fa-solid fa-microchip';
  if (lower === 'memory' || lower.includes('ram')) return 'fa-solid fa-memory';
  if (lower === 'graphics' || lower.includes('gpu') || lower.includes('video'))
    return 'fa-solid fa-display';
  if (lower.includes('directx')) return 'fa-solid fa-bolt';
  if (lower === 'storage' || lower.includes('disk') || lower.includes('drive'))
    return 'fa-solid fa-hard-drive';
  if (lower === 'network' || lower.includes('internet'))
    return 'fa-solid fa-network-wired';
  if (lower.includes('sound') || lower.includes('audio'))
    return 'fa-solid fa-volume-high';
  return 'fa-solid fa-sliders';
}

interface SpecColumnProps {
  title: string;
  accent: 'cyan' | 'fuchsia';
  block: SteamRequirementBlock;
}

const SpecColumn: React.FC<SpecColumnProps> = ({ title, accent, block }) => {
  const isCyan = accent === 'cyan';
  const hasContent = block.items.length > 0 || block.notes.length > 0;

  return (
    <div
      className={`rounded-xl border p-4 bg-[#0d1224]/90 flex flex-col gap-3 ${
        isCyan ? 'border-cyan-500/30' : 'border-fuchsia-500/30'
      }`}
    >
      <div className="flex items-center justify-between border-b border-white/10 pb-2">
        <span
          className={`font-orbitron font-bold text-xs uppercase tracking-wider flex items-center gap-2 ${
            isCyan ? 'text-cyan-300' : 'text-fuchsia-300'
          }`}
        >
          <i
            className={`fa-solid ${isCyan ? 'fa-gauge' : 'fa-gauge-high'} text-xs`}
          ></i>
          <span>{title}</span>
        </span>
      </div>

      {!hasContent ? (
        <p className="text-xs text-gray-400 italic py-2">
          Not listed on Steam Store for this tier.
        </p>
      ) : (
        <>
          {block.items.length > 0 && (
            <dl className="space-y-2.5 text-xs">
              {block.items.map((item, idx) => (
                <div key={`${item.label}-${idx}`} className="flex items-start gap-2.5">
                  <span
                    className={`w-6 h-6 rounded-md shrink-0 flex items-center justify-center mt-0.5 ${
                      isCyan
                        ? 'bg-cyan-950/80 text-cyan-300 border border-cyan-500/25'
                        : 'bg-fuchsia-950/80 text-fuchsia-300 border border-fuchsia-500/25'
                    }`}
                  >
                    <i className={`${getHardwareIconClass(item.label)} text-[11px]`}></i>
                  </span>
                  <div className="min-w-0 flex-1">
                    <dt className="text-[10px] font-orbitron uppercase tracking-wider text-gray-400">
                      {item.label}
                    </dt>
                    <dd className="text-gray-100 leading-snug break-words mt-0.5">
                      {item.value}
                    </dd>
                  </div>
                </div>
              ))}
            </dl>
          )}

          {block.notes.length > 0 && (
            <div className="pt-2.5 border-t border-white/10 space-y-1">
              <div className="text-[10px] font-orbitron uppercase tracking-wider text-amber-300/90 flex items-center gap-1.5">
                <i className="fa-solid fa-circle-info text-[10px]"></i>
                <span>Additional Notes</span>
              </div>
              {block.notes.map((note, idx) => (
                <p key={idx} className="text-[11px] text-gray-300 leading-relaxed">
                  {note}
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export const GameModal: React.FC<GameModalProps> = ({
  game,
  isSelected,
  onToggleSelect,
  onClose,
  adminHandle,
  onSendToTelegram,
  onSelectGenre,
  onSaveGameSpec,
  steamOnlineDiscountPercent = 0,
  showSteamOfflinePrice = false,
  showProductPrice = false,
}) => {
  const [imgError, setImgError] = useState(false);
  const [steamSpec, setSteamSpec] = useState<SteamSpecResponse | null>(null);
  const [specLoading, setSpecLoading] = useState(false);
  const [specError, setSpecError] = useState<string | null>(null);
  const [showPcChecker, setShowPcChecker] = useState(false);
  const [aiReport, setAiReport] = useState<PcCompatibilityReport | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [userPcSpecs, setUserPcSpecs] = useState<UserPcSpecs>(() => loadSavedPcSpecs());
  const pcCheckerRef = useRef<HTMLDivElement>(null);

  const isProduct = Boolean(game?.tag.toLowerCase().includes('product'));
  const isSteamOnline = Boolean(
    game?.tag.toLowerCase().includes('steam') && game?.tag.toLowerCase().includes('online')
  );
  const isSteamOffline = Boolean(
    game?.tag.toLowerCase().includes('steam') && !game?.tag.toLowerCase().includes('online')
  );
  const isFreeGame = Boolean(game && isFreeGameTag(game.tag));
  const shouldShowStandardPrice =
    (isSteamOffline && showSteamOfflinePrice) || (isProduct && showProductPrice);
  const isSteamSkipped = Boolean(game?.skipSteamLink);

  const loadSpecs = useCallback(
    async (targetGame: Game, forceRefresh = false) => {
      setSpecLoading(true);
      setSpecError(null);
      try {
        const result = await fetchSteamSpec({
          name: targetGame.name,
          link: targetGame.link,
          forceRefresh,
          existingSpec: targetGame.steamSpec,
        });
        setSteamSpec(result);
        if (onSaveGameSpec && (!targetGame.steamSpec || forceRefresh)) {
          onSaveGameSpec(targetGame, result);
        }
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to retrieve Steam PC system requirements.';
        setSpecError(message);
      } finally {
        setSpecLoading(false);
      }
    },
    [onSaveGameSpec]
  );

  useEffect(() => {
    setImgError(false);
    setSteamSpec(null);
    setSpecError(null);
    setSpecLoading(false);
    setShowPcChecker(false);
    setAiReport(null);
    setAiLoading(false);
    setAiError(null);

    if (!game) return;
    if (!game.tag.toLowerCase().includes('product') && !game.skipSteamLink) {
      void loadSpecs(game, false);
    }
  }, [game, loadSpecs]);

  const updateUserPcField = <K extends keyof UserPcSpecs>(key: K, value: UserPcSpecs[K]) => {
    setAiReport(null);
    setAiError(null);
    setUserPcSpecs((prev) => {
      const next: UserPcSpecs = {
        ...prev,
        [key]: value,
      };
      savePcSpecs(next);
      return next;
    });
  };

  const handleClearPcSpecs = () => {
    const empty = getEmptyPcSpecs();
    setUserPcSpecs(empty);
    setAiReport(null);
    setAiError(null);
    savePcSpecs(empty);
  };

  const handleCheckWithAi = async () => {
    if (!game || !steamSpec) return;
    if (!userPcSpecs.cpu.trim() && !userPcSpecs.gpu.trim() && userPcSpecs.ramGb <= 0) {
      setAiError('សូមវាយបញ្ចូល CPU, RAM ឬ GPU យ៉ាងតិច ១ មុនពេលឱ្យ Google AI វិភាគ។');
      return;
    }

    setAiLoading(true);
    setAiError(null);
    try {
      const report = await analyzePcCompatibilityWithAi(game.name, userPcSpecs, steamSpec);
      setAiReport(report);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to analyze specs with Google AI.';
      setAiError(message);
    } finally {
      setAiLoading(false);
    }
  };

  const handleOpenPcChecker = () => {
    setShowPcChecker((prev) => {
      const next = !prev;
      if (next) {
        if (!steamSpec && !specLoading && game) {
          void loadSpecs(game, false);
        }
        window.setTimeout(() => {
          pcCheckerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 80);
      }
      return next;
    });
  };

  const localCompatibilityReport = useMemo(() => {
    if (!showPcChecker || !steamSpec) return null;
    return comparePcWithGameSpec(userPcSpecs, steamSpec);
  }, [showPcChecker, steamSpec, userPcSpecs]);

  const compatibilityReport = aiReport ?? localCompatibilityReport;

  if (!game) return null;

  const fallbackImg = `https://placehold.co/800x600/131b2e/ffffff?text=${encodeURIComponent(
    game.name
  )}`;
  const activeCover = !imgError
    ? game.img || steamSpec?.coverImage || fallbackImg
    : steamSpec?.coverImage || fallbackImg;
  const telegramPostUrl = resolveGameTelegramPostUrl(game);
  const isLinkVideoSource = Boolean(parseVideoEmbedSource(game.link, { allowGoogleDrive: false }));
  const steamStoreUrl =
    game.link && !isLinkVideoSource
      ? game.link
      : !isSteamSkipped
      ? steamSpec?.steamUrl
      : undefined;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-3xl lg:max-w-4xl bg-[#0b1121] border border-purple-500/45 rounded-2xl shadow-[0_24px_70px_rgba(0,0,0,0.88)] overflow-hidden my-4 max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close modal"
          className="absolute top-3.5 right-3.5 z-20 w-8 h-8 rounded-lg bg-black/70 text-gray-200 hover:text-white flex items-center justify-center backdrop-blur-sm hover:bg-black/90 border border-white/15 transition cursor-pointer"
        >
          <i className="fa-solid fa-xmark text-sm"></i>
        </button>

        {/* Scrollable Content Container */}
        <div className="overflow-y-auto flex-1">
          {/* Top Game Header Banner */}
          <div className="p-5 sm:p-6 bg-gradient-to-b from-[#151c36] to-[#0b1121] border-b border-purple-900/40 flex flex-col sm:flex-row gap-5">
            {/* Cover Artwork */}
            <div className="w-full sm:w-44 md:w-48 aspect-[3/4] shrink-0 rounded-xl overflow-hidden bg-[#080d1a] border border-purple-500/30 shadow-lg mx-auto sm:mx-0 max-w-[200px]">
              <img
                src={activeCover}
                alt={game.name}
                referrerPolicy="no-referrer"
                onError={() => setImgError(true)}
                className="w-full h-full object-cover object-top"
              />
            </div>

            {/* Title & Steam Metadata (No Description, No Price) */}
            <div className="flex-1 min-w-0 flex flex-col justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2 mb-2 pr-8">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-purple-500/15 border border-purple-500/40 text-purple-300 font-orbitron font-bold text-[10px] uppercase tracking-wider">
                    <i
                      className={
                        isProduct
                          ? 'fa-solid fa-box-open'
                          : game.tag.toLowerCase().includes('steam')
                          ? 'fa-brands fa-steam'
                          : isFreeGameTag(game.tag)
                          ? 'fa-solid fa-gamepad'
                          : 'fa-solid fa-gift'
                      }
                    ></i>
                    <span>{game.tag}</span>
                  </span>
                  {game.genre &&
                    (onSelectGenre ? (
                      <button
                        type="button"
                        onClick={() => {
                          onSelectGenre(game.genre);
                          onClose();
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-cyan-500/10 hover:bg-cyan-500/25 border border-cyan-500/35 hover:border-cyan-400 text-cyan-300 font-rajdhani font-bold text-xs transition cursor-pointer"
                        title={`Filter catalog by ${game.genre}`}
                      >
                        <span>{game.genre}</span>
                        <i className="fa-solid fa-filter text-[9px] opacity-80"></i>
                      </button>
                    ) : (
                      <span className="inline-block px-2.5 py-0.5 rounded-md bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 font-rajdhani font-bold text-xs">
                        {game.genre}
                      </span>
                    ))}
                </div>

                <h3 className="font-orbitron text-xl sm:text-2xl font-extrabold text-white uppercase tracking-wide leading-snug">
                  {game.name}
                </h3>

                {/* Steam Matched Metadata */}
                {steamSpec ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-300">
                    <span className="inline-flex items-center gap-1.5 text-emerald-300 font-medium">
                      <i className="fa-brands fa-steam text-xs"></i>
                      <span>Steam: {steamSpec.matchedName}</span>
                    </span>
                    {steamSpec.developers.length > 0 && (
                      <span className="text-gray-400">
                        Dev: <strong className="text-gray-200">{steamSpec.developers.join(', ')}</strong>
                      </span>
                    )}
                    {steamSpec.releaseDate && (
                      <span className="text-gray-400">
                        Release: <strong className="text-gray-200">{steamSpec.releaseDate}</strong>
                      </span>
                    )}
                  </div>
                  ) : (
                    game.barcode && (
                      <p className="mt-2 text-xs text-gray-400 font-mono">
                        SKU: {game.barcode}
                      </p>
                    )
                  )}

                  {isFreeGame && game.description?.trim() && (
                    <div className="mt-3 rounded-xl bg-emerald-950/35 border border-emerald-500/35 px-3.5 py-2.5">
                      <div className="text-[10px] font-orbitron font-bold uppercase tracking-wider text-emerald-300 flex items-center gap-1.5 mb-1">
                        <i className="fa-solid fa-align-left text-[10px]"></i>
                        <span>Description</span>
                      </div>
                      <p className="text-xs sm:text-[13px] text-gray-200 leading-relaxed whitespace-pre-line break-words">
                        {renderRichDescription(game.description.trim())}
                      </p>
                    </div>
                  )}

                  {isSteamOnline && (() => {
                    const pricing = computeSteamOnlinePricing(game, steamOnlineDiscountPercent);
                    if (pricing.steamOriginalPrice === undefined) return null;
                    return (
                      <div className="mt-3 inline-flex items-center rounded-xl overflow-hidden bg-[#0a101b] border border-slate-700/80 tabular-nums px-2 py-1.5 gap-3">
                        {pricing.hasDiscount ? (
                          <div className="flex items-stretch shrink-0">
                            <div className="px-2 py-1 bg-gradient-to-b from-[#0ea5e9] to-[#0077e6] -skew-x-12 flex items-center rounded-l-[3px]">
                              <span className="skew-x-12 text-white font-sans font-extrabold text-[11px] leading-none">
                                Up to
                              </span>
                            </div>
                            <div className="px-2.5 py-1 bg-gradient-to-b from-[#ff6a13] to-[#ea4200] -skew-x-12 -ml-1 flex items-center rounded-r-[3px]">
                              <span className="skew-x-12 text-white font-sans font-black text-sm leading-none">
                                -{pricing.discountPercent}%
                              </span>
                            </div>
                          </div>
                        ) : (
                          <span className="px-2.5 py-1 rounded bg-slate-800/90 text-slate-300 font-mono font-bold text-xs">
                            0% OFF
                          </span>
                        )}
                        <div className="pr-2 flex items-baseline gap-2.5">
                          {pricing.hasDiscount ? (
                            <>
                              <span className="text-xs font-mono text-slate-400 line-through">
                                Steam ${pricing.steamOriginalPrice.toFixed(2)}
                              </span>
                              <span className="text-base font-mono font-extrabold text-white">
                                ${pricing.finalPrice?.toFixed(2)}
                              </span>
                            </>
                          ) : (
                            <>
                              <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                                Steam Full
                              </span>
                              <span className="text-base font-mono font-extrabold text-sky-300">
                                ${pricing.steamOriginalPrice.toFixed(2)}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {shouldShowStandardPrice && game && (
                    <div className="mt-3 inline-flex items-center rounded-xl bg-[#0a101b] border border-emerald-500/40 tabular-nums px-3 py-1.5 gap-2.5">
                      <span className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                        {isProduct ? 'Product Price' : 'Steam Offline'}
                      </span>
                      <span className="text-base font-mono font-extrabold text-emerald-300">
                        {StorageService.getGamePrice(game) <= 0
                          ? 'FREE'
                          : `$${StorageService.getGamePrice(game).toFixed(2)}`}
                      </span>
                    </div>
                  )}
              </div>

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center gap-2 pt-2">
                {!isFreeGame && onSendToTelegram && (
                  <button
                    type="button"
                    onClick={() => onSendToTelegram(game)}
                    className="py-2 px-4 rounded-xl font-orbitron font-bold text-xs text-white bg-gradient-to-r from-[#00b4ff] to-[#00d2ff] hover:from-[#00a2eb] hover:to-[#00bde6] transition-all shadow-lg shadow-cyan-950/60 flex items-center gap-2 cursor-pointer whitespace-nowrap"
                  >
                    <i className="fa-brands fa-telegram text-sm"></i>
                    <span>ផ្ញើទៅ Admin (@{(adminHandle || 'kanigame168').replace('@', '')})</span>
                  </button>
                )}

                {!isFreeGame && (
                  <button
                    type="button"
                    onClick={() => onToggleSelect(game)}
                    className={`py-2 px-4 rounded-xl font-orbitron font-bold text-xs transition flex items-center gap-2 cursor-pointer whitespace-nowrap ${
                      isSelected
                        ? 'bg-red-600/90 hover:bg-red-500 text-white shadow-md shadow-red-950/50'
                        : 'bg-[#1e293b] hover:bg-[#273549] text-gray-100 border border-slate-700/80'
                    }`}
                  >
                    <i className={`fa-solid ${isSelected ? 'fa-xmark' : 'fa-check'}`}></i>
                    <span>{isSelected ? 'លុបចេញពីបញ្ជី' : 'ជ្រើសរើស Game នេះ'}</span>
                  </button>
                )}

                {steamStoreUrl && (
                  <a
                    href={steamStoreUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`py-2 px-3.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition whitespace-nowrap border ${
                      isFreeGame && !steamStoreUrl.toLowerCase().includes('steampowered.com')
                        ? 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white border-emerald-400/50 shadow-md'
                        : 'bg-slate-800/90 hover:bg-slate-700 text-cyan-300 hover:text-cyan-200 border-cyan-500/35'
                    }`}
                  >
                    <i
                      className={
                        isFreeGame && !steamStoreUrl.toLowerCase().includes('steampowered.com')
                          ? 'fa-solid fa-download'
                          : 'fa-brands fa-steam'
                      }
                    ></i>
                    <span>
                      {isFreeGame && !steamStoreUrl.toLowerCase().includes('steampowered.com')
                        ? 'ទាញយក (Download Link)'
                        : 'View on Steam Store'}
                    </span>
                    <i className="fa-solid fa-arrow-up-right-from-square text-[10px]"></i>
                  </a>
                )}

                {!isProduct && (
                  <button
                    type="button"
                    onClick={handleOpenPcChecker}
                    className={`py-2 px-3.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap border ${
                      showPcChecker
                        ? 'bg-gradient-to-r from-emerald-500 to-cyan-500 text-white border-emerald-300 shadow-lg shadow-emerald-950/50'
                        : 'bg-emerald-950/75 hover:bg-emerald-900/90 text-emerald-200 hover:text-white border-emerald-500/45'
                    }`}
                    title="ផ្ទៀងផ្ទាត់ Spec កុំព្យូទ័ររបស់អ្នកជាមួយ Spec ហ្គេមនេះ"
                  >
                    <i className="fa-solid fa-desktop text-[11px]"></i>
                    <span>Check My PC</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Telegram Post Video Embed Section */}
          {telegramPostUrl && (
            <div className="px-5 sm:px-6 pt-5">
              <TelegramPostEmbed postUrl={telegramPostUrl} />
            </div>
          )}

          {/* PC System Requirements Section */}
          <div className="p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-cyan-950/80 border border-cyan-500/35 text-cyan-300 flex items-center justify-center">
                  <i className="fa-solid fa-microchip text-sm"></i>
                </div>
                <div>
                  <h4 className="font-orbitron font-bold text-sm text-white uppercase tracking-wider">
                    PC System Requirements
                  </h4>
                  <p className="text-[11px] text-gray-400">
                    Minimum &amp; Recommended specifications synced from Steam Store
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {(steamSpec || (!isProduct && !isSteamSkipped)) && (
                  <button
                    type="button"
                    disabled={specLoading}
                    onClick={() => void loadSpecs(game, true)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-cyan-300 border border-cyan-500/30 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                    title="Refresh specs from Steam"
                  >
                    <i
                      className={`fa-solid fa-rotate ${specLoading ? 'fa-spin' : ''}`}
                    ></i>
                    <span>Refresh</span>
                  </button>
                )}
              </div>
            </div>

            {/* Product or Unlinked Item: Manual Load Button (Skip Auto-Fetch) */}
            {(isProduct || isSteamSkipped) && !steamSpec && !specLoading && !specError && (
              <div className="rounded-xl border border-indigo-500/30 bg-[#10162b] p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="text-center sm:text-left">
                  <p className="text-xs font-semibold text-gray-200">
                    {isProduct ? 'Hardware / Product Item' : 'Not Linked to Steam Store'}
                  </p>
                  <p className="text-[11px] text-gray-400 mt-0.5">
                    {isProduct
                      ? 'Auto-lookup is skipped for Products. Click below if you want to check Steam Store info anyway.'
                      : 'Steam auto-linking is turned off for this game. Click below only if you want to manually look up PC Specs.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadSpecs(game, false)}
                  className="px-4 py-2 rounded-xl bg-gradient-to-r from-purple-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 text-white text-xs font-orbitron font-bold flex items-center gap-2 transition cursor-pointer shrink-0 whitespace-nowrap"
                >
                  <i className="fa-brands fa-steam"></i>
                  <span>Load Steam Spec</span>
                </button>
              </div>
            )}

            {/* Loading State */}
            {specLoading && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {[0, 1].map((col) => (
                  <div
                    key={col}
                    className="rounded-xl border border-purple-900/40 bg-[#0d1224]/70 p-4 space-y-3 animate-pulse"
                  >
                    <div className="h-4 w-32 bg-slate-700/70 rounded"></div>
                    <div className="h-3 w-full bg-slate-800/80 rounded"></div>
                    <div className="h-3 w-5/6 bg-slate-800/80 rounded"></div>
                    <div className="h-3 w-4/5 bg-slate-800/80 rounded"></div>
                    <div className="h-3 w-3/4 bg-slate-800/80 rounded"></div>
                  </div>
                ))}
              </div>
            )}

            {/* Error State */}
            {!specLoading && specError && (
              <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs text-rose-200">
                  <i className="fa-solid fa-triangle-exclamation text-rose-400 mt-0.5"></i>
                  <div>
                    <p className="font-semibold">Could not load Steam PC Specs</p>
                    <p className="text-rose-300/80 mt-0.5">{specError}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void loadSpecs(game, true)}
                  className="px-3 py-1.5 rounded-lg bg-rose-900/60 hover:bg-rose-800 text-white text-xs font-semibold cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Try Again
                </button>
              </div>
            )}

            {/* PC Compatibility Checker Panel */}
            {showPcChecker && (
              <div
                ref={pcCheckerRef}
                className="rounded-2xl border border-emerald-500/40 bg-[#0d1629] p-4 sm:p-5 space-y-4 shadow-xl"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-emerald-950/90 border border-emerald-500/40 text-emerald-300 flex items-center justify-center">
                      <i className="fa-solid fa-desktop text-sm"></i>
                    </div>
                    <div>
                      <h5 className="font-orbitron font-bold text-xs sm:text-sm text-white uppercase tracking-wider">
                        PC Compatibility Check (ផ្ទៀងផ្ទាត់ Spec PC)
                      </h5>
                      <p className="text-[11px] text-gray-400">
                        វាយបញ្ចូល Spec កុំព្យូទ័ររបស់អ្នកខាងក្រោម ដើម្បីផ្ទៀងផ្ទាត់ជាមួយ Minimum &amp; Recommended របស់ហ្គេម
                      </p>
                    </div>
                  </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        disabled={aiLoading || specLoading || !steamSpec}
                        onClick={() => void handleCheckWithAi()}
                        className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 via-purple-600 to-cyan-600 hover:from-indigo-500 hover:to-cyan-500 disabled:opacity-50 text-white border border-cyan-300/40 text-[11px] font-bold inline-flex items-center gap-1.5 transition cursor-pointer shadow-md shadow-indigo-950/60"
                        title="ប្រើ Google AI វិភាគ Spec កុំព្យូទ័ររបស់អ្នកឱ្យបានច្បាស់ 100%"
                      >
                        <i
                          className={`fa-solid ${
                            aiLoading ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'
                          } text-[10px]`}
                        ></i>
                        <span>{aiLoading ? 'Google AI កំពុងវិភាគ...' : 'Check with Google AI'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleClearPcSpecs}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-gray-300 hover:text-white border border-slate-600 text-[11px] font-semibold inline-flex items-center gap-1.5 transition cursor-pointer"
                        title="សម្អាត Spec ដែលបានវាយ"
                      >
                        <i className="fa-solid fa-eraser text-[10px]"></i>
                        <span>Clear</span>
                      </button>
                    </div>
                  </div>

                  {/* Direct Manual Input Boxes */}
                  <div className="rounded-xl bg-[#090f1d] border border-slate-800 p-3.5 text-xs space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                      <div>
                        <label className="block text-[10px] text-gray-400 uppercase mb-1">
                          OS (ប្រព័ន្ធ)
                        </label>
                        <select
                          value={userPcSpecs.os}
                          onChange={(e) => updateUserPcField('os', e.target.value as PcOsOption)}
                          className="w-full bg-[#131b2e] text-gray-100 text-xs rounded-lg px-2.5 py-2 border border-slate-700 outline-none focus:border-cyan-400"
                        >
                          <option value="Windows 11 64-bit">Windows 11 64-bit</option>
                          <option value="Windows 10 64-bit">Windows 10 64-bit</option>
                          <option value="Windows 7/8 64-bit">Windows 7/8 64-bit</option>
                          <option value="macOS">macOS</option>
                          <option value="Linux">Linux</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-[10px] text-gray-400 uppercase mb-1">
                          CPU (ស៊ីភីយូ)
                        </label>
                        <input
                          type="text"
                          list="kani-cpu-presets"
                          value={userPcSpecs.cpu}
                          onChange={(e) => updateUserPcField('cpu', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleCheckWithAi();
                            }
                          }}
                          placeholder="ឧ. Core i5-12400F"
                          className="w-full bg-[#131b2e] text-gray-100 text-xs rounded-lg px-2.5 py-2 border border-slate-700 outline-none focus:border-cyan-400"
                        />
                        <datalist id="kani-cpu-presets">
                          {CPU_PRESETS.map((cpu) => (
                            <option key={cpu} value={cpu} />
                          ))}
                        </datalist>
                      </div>

                      <div>
                        <label className="block text-[10px] text-gray-400 uppercase mb-1">
                          RAM (GB)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={512}
                          value={userPcSpecs.ramGb > 0 ? userPcSpecs.ramGb : ''}
                          onChange={(e) => {
                            const parsed = parseInt(e.target.value, 10);
                            updateUserPcField(
                              'ramGb',
                              Number.isFinite(parsed) && parsed > 0 ? parsed : 0
                            );
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleCheckWithAi();
                            }
                          }}
                          placeholder="ឧ. 16"
                          className="w-full bg-[#131b2e] text-gray-100 text-xs rounded-lg px-2.5 py-2 border border-slate-700 outline-none focus:border-cyan-400"
                        />
                      </div>

                      <div>
                        <label className="block text-[10px] text-gray-400 uppercase mb-1">
                          GPU (ក្រាហ្វិកកាត)
                        </label>
                        <input
                          type="text"
                          list="kani-gpu-presets"
                          value={userPcSpecs.gpu}
                          onChange={(e) => updateUserPcField('gpu', e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleCheckWithAi();
                            }
                          }}
                          placeholder="ឧ. RTX 3060 / GTX 1650"
                          className="w-full bg-[#131b2e] text-gray-100 text-xs rounded-lg px-2.5 py-2 border border-slate-700 outline-none focus:border-cyan-400"
                        />
                        <datalist id="kani-gpu-presets">
                          {GPU_PRESETS.map((gpu) => (
                            <option key={gpu} value={gpu} />
                          ))}
                        </datalist>
                      </div>

                      <div>
                        <label className="block text-[10px] text-gray-400 uppercase mb-1">
                          Storage ទំនេរ (GB)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={20000}
                          value={userPcSpecs.storageFreeGb ?? ''}
                          onChange={(e) => {
                            const parsed = parseInt(e.target.value, 10);
                            updateUserPcField(
                              'storageFreeGb',
                              Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
                            );
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleCheckWithAi();
                            }
                          }}
                          placeholder="ឧ. 150 (ស្រេចចិត្ត)"
                          className="w-full bg-[#131b2e] text-gray-100 text-xs rounded-lg px-2.5 py-2 border border-slate-700 outline-none focus:border-cyan-400"
                        />
                      </div>
                    </div>

                    {aiError && (
                      <div className="rounded-lg bg-rose-950/45 border border-rose-500/40 px-3 py-2 text-[11px] text-rose-200 flex items-start gap-2">
                        <i className="fa-solid fa-triangle-exclamation text-rose-400 mt-0.5"></i>
                        <span>{aiError}</span>
                      </div>
                    )}
                  </div>

                  {/* Comparison Verdict & Rows */}
                  {specLoading ? (
                    <div className="p-4 rounded-xl bg-[#090f1d] border border-cyan-500/30 text-xs text-cyan-200 flex items-center gap-2">
                      <i className="fa-solid fa-spinner fa-spin"></i>
                      <span>កំពុងទាញ Spec របស់ហ្គេមពី Steam ដើម្បីផ្ទៀងផ្ទាត់...</span>
                    </div>
                  ) : !steamSpec ? (
                    <div className="p-4 rounded-xl bg-amber-950/30 border border-amber-500/35 text-xs text-amber-200 flex items-center justify-between gap-3">
                      <span>មិនទាន់មាន Steam PC Spec សម្រាប់ហ្គេមនេះទេ ដើម្បីផ្ទៀងផ្ទាត់។</span>
                      <button
                        type="button"
                        onClick={() => void loadSpecs(game, false)}
                        className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold shrink-0 cursor-pointer"
                      >
                        Load Steam Spec
                      </button>
                    </div>
                  ) : (
                    compatibilityReport && (
                      <div className="space-y-3">
                        <div
                          className={`p-3.5 rounded-xl border flex items-start gap-3 ${
                            compatibilityReport.overall === 'recommended'
                              ? 'bg-emerald-950/50 border-emerald-500/55 text-emerald-100'
                              : compatibilityReport.overall === 'minimum'
                              ? 'bg-cyan-950/50 border-cyan-500/50 text-cyan-100'
                              : compatibilityReport.overall === 'below'
                              ? 'bg-rose-950/50 border-rose-500/55 text-rose-100'
                              : 'bg-amber-950/40 border-amber-500/45 text-amber-100'
                          }`}
                        >
                          <div className="mt-0.5 text-lg shrink-0">
                            <i
                              className={`fa-solid ${
                                compatibilityReport.overall === 'recommended'
                                  ? 'fa-circle-check text-emerald-400'
                                  : compatibilityReport.overall === 'minimum'
                                  ? 'fa-circle-check text-cyan-400'
                                  : compatibilityReport.overall === 'below'
                                  ? 'fa-circle-xmark text-rose-400'
                                  : 'fa-circle-exclamation text-amber-400'
                              }`}
                            ></i>
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-xs sm:text-sm">
                                {compatibilityReport.headlineKm}
                              </span>
                              {compatibilityReport.analyzedByAi && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/25 border border-cyan-400/45 text-cyan-200 text-[10px] font-semibold">
                                  <i className="fa-solid fa-sparkles text-[9px]"></i>
                                  <span>Google AI Analysis</span>
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] opacity-85 mt-0.5">
                              {compatibilityReport.headlineEn} — {compatibilityReport.summaryKm}
                            </div>
                          </div>
                        </div>

                      <div className="divide-y divide-slate-800/80 rounded-xl border border-slate-800 bg-[#090f1d] overflow-hidden">
                        {compatibilityReport.components.map((row) => (
                          <div
                            key={row.key}
                            className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-orbitron font-bold text-[11px] text-white uppercase">
                                  {row.label}
                                </span>
                                <span className="text-[11px] text-gray-400">({row.labelKm})</span>
                                <span
                                  className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                                    row.status === 'recommended'
                                      ? 'bg-emerald-600/80 text-white'
                                      : row.status === 'minimum'
                                      ? 'bg-cyan-700/80 text-white'
                                      : row.status === 'below'
                                      ? 'bg-rose-600/85 text-white'
                                      : 'bg-slate-700 text-gray-200'
                                  }`}
                                >
                                  {row.status === 'recommended'
                                    ? 'Recommended ✓'
                                    : row.status === 'minimum'
                                    ? 'Minimum OK'
                                    : row.status === 'below'
                                    ? 'Not Enough ✕'
                                    : 'Manual Check'}
                                </span>
                              </div>
                              <p className="text-[11px] text-gray-300">{row.note}</p>
                            </div>

                            <div className="grid grid-cols-3 gap-2 sm:w-[340px] shrink-0 text-[10px]">
                              <div className="bg-[#11192e] rounded px-2 py-1 border border-slate-800">
                                <span className="text-gray-400 block">Your PC</span>
                                <span className="text-white font-semibold line-clamp-2">
                                  {row.userValue}
                                </span>
                              </div>
                              <div className="bg-[#11192e] rounded px-2 py-1 border border-slate-800">
                                <span className="text-cyan-300/80 block">Minimum</span>
                                <span className="text-gray-200 line-clamp-2">{row.minValue}</span>
                              </div>
                              <div className="bg-[#11192e] rounded px-2 py-1 border border-slate-800">
                                <span className="text-fuchsia-300/80 block">Recommended</span>
                                <span className="text-gray-200 line-clamp-2">{row.recValue}</span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                )}
              </div>
            )}

            {/* Side-by-side Minimum & Recommended Specs */}
            {!specLoading && steamSpec && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <SpecColumn title="Minimum" accent="cyan" block={steamSpec.minimum} />
                <SpecColumn
                  title="Recommended"
                  accent="fuchsia"
                  block={steamSpec.recommended}
                />
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-purple-900/40 bg-[#0e1529] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[11px] text-gray-400">
            <span>{steamSpec ? `App ID: ${steamSpec.appId}` : game.tag}</span>
            {steamSpec && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-[10px] font-medium">
                <i className="fa-solid fa-database text-[9px]"></i>
                <span>Saved in Website</span>
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="py-1.5 px-4 rounded-xl font-rajdhani font-bold text-xs sm:text-sm bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/45 transition cursor-pointer shrink-0"
          >
            បិទ (Close)
          </button>
        </div>
      </div>
    </div>
  );
};
