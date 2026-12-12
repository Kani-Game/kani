import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Game, SteamSpecData } from '../types/game';
import { compressImageFile, compressDataUrl, blobToCompressedDataUrl } from '../utils/imageUtils';
import { extractSteamAppId, fetchSteamSpec } from '../services/steamService';
import { RichDescriptionEditor } from './RichDescription';
import { parseVideoEmbedSource } from './TelegramPostEmbed';

interface POSUploadProductModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaveProduct: (game: Omit<Game, 'id'> & { id?: string }) => Game;
  onOpenMultiUpload?: () => void;
  editingProduct?: Game | null;
  exchangeRate?: number;
}

const PRESET_COVERS = [
  {
    name: 'Cyberpunk 2077',
    url: 'https://images.unsplash.com/photo-1542751371-adc38448a05e?w=600&auto=format&fit=crop&q=80',
    genre: 'Sci-Fi RPG',
  },
  {
    name: 'Elden Ring',
    url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=600&auto=format&fit=crop&q=80',
    genre: 'Action RPG',
  },
  {
    name: 'God of War',
    url: 'https://images.unsplash.com/photo-1579373903781-fd5c0c30c4cd?w=600&auto=format&fit=crop&q=80',
    genre: 'Action Adventure',
  },
  {
    name: 'Black Myth: Wukong',
    url: 'https://images.unsplash.com/photo-1538481199705-c710c4e965fc?w=600&auto=format&fit=crop&q=80',
    genre: 'Soulslike Action',
  },
  {
    name: 'Gaming Accessories',
    url: 'https://images.unsplash.com/photo-1527814050087-3793815479db?w=600&auto=format&fit=crop&q=80',
    genre: 'Hardware',
  },
];

export const POSUploadProductModal: React.FC<POSUploadProductModalProps> = ({
  isOpen,
  onClose,
  onSaveProduct,
  onOpenMultiUpload,
  editingProduct,
  exchangeRate = 4100,
}) => {
  const [name, setName] = useState(editingProduct?.name || '');
  const [tag, setTag] = useState(editingProduct?.tag || 'Steam Offline');
  const [customTag, setCustomTag] = useState('');
  const [genre, setGenre] = useState(editingProduct?.genre || 'Action RPG');
  const [price, setPrice] = useState<string>(
    editingProduct?.price !== undefined ? editingProduct.price.toString() : '5.00'
  );
  // Buy-in cost price: auto = 0, but user can input
  const [costPrice, setCostPrice] = useState<string>(
    editingProduct?.costPrice !== undefined ? editingProduct.costPrice.toString() : '0'
  );
  const [img, setImg] = useState(
    editingProduct?.img ||
      'https://images.unsplash.com/photo-1542751371-adc38448a05e?w=600&auto=format&fit=crop&q=80'
  );
  const [urlInputVal, setUrlInputVal] = useState(
    editingProduct?.img && editingProduct.img.startsWith('http') ? editingProduct.img : ''
  );
  const [pasteFeedback, setPasteFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [barcode, setBarcode] = useState(
    editingProduct?.barcode ||
      `SKU-${Math.floor(100000 + Math.random() * 900000)}`
  );
  const [stock, setStock] = useState<string>(
    editingProduct?.stock !== undefined ? editingProduct.stock.toString() : ''
  );
  const [isDigital, setIsDigital] = useState(editingProduct?.stock === undefined);
  const [description, setDescription] = useState(editingProduct?.description || '');
  const [link, setLink] = useState(editingProduct?.link || '');
  const [telegramPostUrl, setTelegramPostUrl] = useState(editingProduct?.telegramPostUrl || '');
  const [steamAutoLink, setSteamAutoLink] = useState(
    editingProduct?.link && extractSteamAppId(editingProduct.link) ? editingProduct.link : ''
  );
  const [steamGenres, setSteamGenres] = useState<string[]>([]);
  const [fetchedSteamSpec, setFetchedSteamSpec] = useState<SteamSpecData | undefined>(
    editingProduct?.steamSpec
  );
  const [linkToSteam, setLinkToSteam] = useState<boolean>(
    editingProduct
      ? !editingProduct.skipSteamLink &&
          Boolean(editingProduct.steamSpec || extractSteamAppId(editingProduct.link))
      : false
  );
  const [isSteamFetching, setIsSteamFetching] = useState(false);
  const [steamFeedback, setSteamFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);
  const [imgError, setImgError] = useState(false);
  const [isUploadingFile, setIsUploadingFile] = useState(false);
  const [isUploadingVideo, setIsUploadingVideo] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const lastAutoFetchedAppIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName(editingProduct?.name || '');
    setTag(editingProduct?.tag || 'Steam Offline');
    setCustomTag('');
    setGenre(editingProduct?.genre || 'Action RPG');
    setPrice(
      editingProduct?.price !== undefined ? editingProduct.price.toString() : '5.00'
    );
    setCostPrice(
      editingProduct?.costPrice !== undefined ? editingProduct.costPrice.toString() : '0'
    );
    const initialImg =
      editingProduct?.img ||
      'https://images.unsplash.com/photo-1542751371-adc38448a05e?w=600&auto=format&fit=crop&q=80';
    setImg(initialImg);
    setUrlInputVal(initialImg.startsWith('http') ? initialImg : '');
    setBarcode(
      editingProduct?.barcode || `SKU-${Math.floor(100000 + Math.random() * 900000)}`
    );
    setStock(editingProduct?.stock !== undefined ? editingProduct.stock.toString() : '');
    setIsDigital(editingProduct?.stock === undefined);
    setDescription(editingProduct?.description || '');
    const initialLink = editingProduct?.link || '';
    const hasInitialSteam = Boolean(
      editingProduct?.steamSpec || extractSteamAppId(initialLink)
    );
    setLink(initialLink);
    setTelegramPostUrl(editingProduct?.telegramPostUrl || '');
    setSteamAutoLink(extractSteamAppId(initialLink) ? initialLink : '');
    setSteamGenres(editingProduct?.steamSpec?.genres || []);
    setFetchedSteamSpec(editingProduct?.steamSpec);
    setLinkToSteam(
      editingProduct ? !editingProduct.skipSteamLink && hasInitialSteam : false
    );
    lastAutoFetchedAppIdRef.current = extractSteamAppId(initialLink);
    setSteamFeedback(null);
    setPasteFeedback(null);
    setValidationError(null);
    setImgError(false);
  }, [isOpen, editingProduct]);

  const handleFetchFromSteam = useCallback(
    async (mode: 'link' | 'name', explicitLink?: string) => {
      const targetLink = (explicitLink !== undefined ? explicitLink : steamAutoLink).trim();
      const targetName = name.trim();

      if (mode === 'link' && !targetLink) {
        setSteamFeedback({
          type: 'error',
          text: 'Please paste a Steam Store URL or App ID first.',
        });
        return;
      }
      if (mode === 'name' && !targetName) {
        setSteamFeedback({
          type: 'error',
          text: 'Please enter a game name before clicking Find.',
        });
        return;
      }

      setIsSteamFetching(true);
      setSteamFeedback({
        type: 'info',
        text:
          mode === 'link'
            ? 'Fetching exact Steam game details & verified cover...'
            : `Searching Steam Store for "${targetName}"...`,
      });

      try {
        const spec = await fetchSteamSpec(
          mode === 'link' ? { link: targetLink } : { name: targetName }
        );
        lastAutoFetchedAppIdRef.current = spec.appId;

        setName(spec.matchedName);
        setFetchedSteamSpec(spec);
        setLinkToSteam(true);
        setSteamGenres(Array.isArray(spec.genres) ? spec.genres : []);
        const resolvedGenre =
          spec.primaryGenre || (Array.isArray(spec.genres) ? spec.genres[0] || '' : '');
        if (resolvedGenre) setGenre(resolvedGenre);
        if (spec.coverImage) {
          setImg(spec.coverImage);
          setUrlInputVal(spec.coverImage.startsWith('http') ? spec.coverImage : '');
          setImgError(false);
        }
        setLink(spec.steamUrl);
        setSteamAutoLink(spec.steamUrl);
        setValidationError(null);
        // Strictly do NOT auto-fill or overwrite description
        setSteamFeedback({
          type: 'success',
          text: `Synced "${spec.matchedName}" (App ID: ${spec.appId}) — Cover, Genre & Steam Link filled.`,
        });
      } catch (err) {
        setSteamFeedback({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Could not fetch details from Steam Store.',
        });
      } finally {
        setIsSteamFetching(false);
      }
    },
    [steamAutoLink, name]
  );

  // Auto-fetch when a valid Steam link or App ID is pasted/entered into Steam Store Link (Auto)
  useEffect(() => {
    if (!isOpen) return;
    const detectedAppId = extractSteamAppId(steamAutoLink);
    if (!detectedAppId || detectedAppId === lastAutoFetchedAppIdRef.current) return;

    const timer = window.setTimeout(() => {
      void handleFetchFromSteam('link', steamAutoLink);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [isOpen, steamAutoLink, handleFetchFromSteam]);

  if (!isOpen) return null;

  const numPrice = parseFloat(price) || 0;
  const khrPrice = Math.round(numPrice * exchangeRate);

  const handleGenerateBarcode = () => {
    const randomSku = `KG-${Math.floor(100000 + Math.random() * 900000)}`;
    setBarcode(randomSku);
  };

  const handleApplyUrl = async (rawUrl: string) => {
    const clean = rawUrl.trim();
    if (!clean) return;
    if (clean.startsWith('data:image/')) {
      try {
        const compressed = await compressDataUrl(clean, 640, 850, 0.82, 480_000);
        setUrlInputVal('');
        setImg(compressed);
        setImgError(false);
        setValidationError(null);
        setPasteFeedback({ type: 'success', text: '✅ បាន Compress និង Paste រូបភាពជោគជ័យ!' });
        setTimeout(() => setPasteFeedback(null), 3500);
      } catch (err) {
        setValidationError(
          err instanceof Error
            ? err.message
            : 'រូបភាពធំពេកសម្រាប់ Cloud Sync — សូមជ្រើសរើសរូបភាពតូចជាងនេះ ឬប្រើ Image URL'
        );
      }
      return;
    }
    setUrlInputVal(clean);
    setImg(clean);
    setImgError(false);
    setValidationError(null);
    setPasteFeedback({ type: 'success', text: '✅ បាន Paste Link រូបភាពជោគជ័យ!' });
    setTimeout(() => setPasteFeedback(null), 3500);
  };

  const handlePasteUrlOrClipboard = async () => {
    setValidationError(null);
    // 1. Try reading directly from modern clipboard API
    try {
      // Check for copied image blob (e.g. screenshot, image from web)
      if (navigator.clipboard?.read) {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgType = item.types.find((t) => t.startsWith('image/'));
            if (imgType) {
              const blob = await item.getType(imgType);
              setIsUploadingFile(true);
              try {
                const compressed = await blobToCompressedDataUrl(blob, 640, 850, 0.82, 480_000);
                setImg(compressed);
                setUrlInputVal('');
                setImgError(false);
                setPasteFeedback({
                  type: 'success',
                  text: '✅ បាន Compress & Paste រូបភាពពី Clipboard ជោគជ័យ!',
                });
                setTimeout(() => setPasteFeedback(null), 3500);
              } catch (err) {
                setValidationError(
                  err instanceof Error
                    ? err.message
                    : 'មិនអាច Compress រូបភាពពី Clipboard បានទេ — សូមប្រើ Upload Image ឬ Image URL'
                );
              } finally {
                setIsUploadingFile(false);
              }
              return;
            }
          }
        } catch {
          // If read() fails or lacks permission, continue to readText()
        }
      }

      // Check for copied text URL
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        const clean = text.trim();
        if (clean) {
          await handleApplyUrl(clean);
          return;
        }
      }
    } catch (err) {
      console.warn('Clipboard read error or permission denied:', err);
    }

    // 2. Fallback: focus input so user can press Ctrl+V directly
    urlInputRef.current?.focus();
    urlInputRef.current?.select();
    setPasteFeedback({
      type: 'info',
      text: 'សូមចុច Ctrl+V (ឬ Right-click > Paste) ក្នុងប្រអប់ URL ខាងក្រោម',
    });
  };

  const handleModalPaste = async (e: React.ClipboardEvent) => {
    // If an image file was copied to clipboard, compress and load it immediately
    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          const file = items[i].getAsFile();
          if (file) {
            e.preventDefault();
            setIsUploadingFile(true);
            setValidationError(null);
            try {
              const compressed = await compressImageFile(file, 640, 850, 0.82, 480_000);
              setImg(compressed);
              setUrlInputVal('');
              setImgError(false);
              setPasteFeedback({
                type: 'success',
                text: '✅ បាន Compress & Paste រូបភាពពី Clipboard ជោគជ័យ!',
              });
              setTimeout(() => setPasteFeedback(null), 3500);
            } catch (err) {
              setValidationError(
                err instanceof Error
                  ? err.message
                  : 'មិនអាច Compress រូបភាពពី Clipboard បានទេ — សូមជ្រើសរើសរូបភាព JPG/PNG តូចជាងនេះ'
              );
            } finally {
              setIsUploadingFile(false);
            }
            return;
          }
        }
      }
    }

    // If active element is not an input/textarea and text is an image URL, auto-apply it
    const activeEl = document.activeElement?.tagName?.toLowerCase();
    if (activeEl !== 'input' && activeEl !== 'textarea') {
      const pastedText = e.clipboardData?.getData('text')?.trim();
      if (
        pastedText &&
        (pastedText.startsWith('http://') ||
          pastedText.startsWith('https://') ||
          pastedText.startsWith('data:image/'))
      ) {
        e.preventDefault();
        await handleApplyUrl(pastedText);
      }
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      if (file.size > 15 * 1024 * 1024) {
        setValidationError('File size ធំពេក (អតិបរមា 15MB)');
        return;
      }
      setIsUploadingFile(true);
      setValidationError(null);
      try {
        const compressedBase64 = await compressImageFile(file, 640, 850, 0.82, 480_000);
        setImg(compressedBase64);
        setUrlInputVal('');
        setImgError(false);
      } catch (err) {
        console.error('Image compression failed', err);
        setValidationError(
          err instanceof Error
            ? err.message
            : 'មិនអាច Compress រូបភាពនេះសម្រាប់ Cloud Sync បានទេ — សូមជ្រើសរើសរូបភាព JPG/PNG/WebP ផ្សេង ឬប្រើ Image URL'
        );
      } finally {
        setIsUploadingFile(false);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setValidationError('សូមបញ្ចូលឈ្មោះ Game ឬ Product!');
      return;
    }

    let safeImg = img.trim() || 'https://placehold.co/600x800/131b2e/ffffff?text=Game';
    if (safeImg.startsWith('data:image/') && safeImg.length > 480_000) {
      setIsUploadingFile(true);
      try {
        safeImg = await compressDataUrl(safeImg, 640, 850, 0.78, 480_000);
      } catch (err) {
        setIsUploadingFile(false);
        setValidationError(
          err instanceof Error
            ? err.message
            : 'រូបភាពធំពេកសម្រាប់ Cloud Sync — សូម Upload រូបភាពតូចជាងនេះ ឬប្រើ Image URL'
        );
        return;
      } finally {
        setIsUploadingFile(false);
      }
    }

    const finalTag = tag === 'CUSTOM' ? (customTag.trim() || 'General') : tag;

    const productData: Omit<Game, 'id'> & { id?: string } = {
      ...(editingProduct?.id ? { id: editingProduct.id } : {}),
      name: name.trim(),
      tag: finalTag,
      genre: genre.trim() || 'General',
      price: numPrice,
      costPrice: parseFloat(costPrice) || 0,
      img: safeImg,
      barcode: barcode.trim() || undefined,
      stock: isDigital ? undefined : parseInt(stock, 10) || 0,
      description: description.trim() || undefined,
      link: link.trim() || undefined,
      telegramPostUrl: telegramPostUrl.trim() || undefined,
      steamSpec: linkToSteam ? fetchedSteamSpec : undefined,
      skipSteamLink: !linkToSteam,
      createdAt: editingProduct?.createdAt || new Date().toISOString(),
    };

    onSaveProduct(productData);
    onClose();
  };

  const handleVideoFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|webm|mov|m4v|ogg)$/i.test(file.name)) {
      setValidationError('សូមជ្រើសរើសឯកសារវីដេអូ (MP4, WebM, MOV, M4V)');
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      setValidationError('ទំហំវីដេអូធំពេក (Max 50MB)');
      return;
    }

    setIsUploadingVideo(true);
    setValidationError(null);
    try {
      const response = await fetch('/api/upload-cover-media', {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'video/mp4',
          'x-file-name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.url) {
        throw new Error(payload?.error || 'Upload failed');
      }
      setTelegramPostUrl(payload.url);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : 'Failed to upload video.');
    } finally {
      setIsUploadingVideo(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200"
      onClick={onClose}
      onPaste={handleModalPaste}
    >
      <div
        className="relative w-full max-w-6xl 2xl:max-w-[1360px] bg-[#0f172a] border border-purple-500/40 rounded-2xl shadow-2xl overflow-hidden my-4 flex flex-col max-h-[92vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-purple-900/40 bg-[#131b2e]">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-purple-600 to-cyan-500 flex items-center justify-center text-white shadow-neon-purple">
              <i className="fa-solid fa-cloud-arrow-up text-lg"></i>
            </div>
            <div>
              <h3 className="font-orbitron font-bold text-lg text-white">
                {editingProduct ? 'EDIT PRODUCT / GAME' : 'UPLOAD PRODUCT IN POS'}
              </h3>
              <p className="text-xs text-purple-300 font-rajdhani">
                {editingProduct
                  ? 'កែប្រែទិន្នន័យផលិតផល'
                  : 'បញ្ចូលផលិតផលក្នុង POS នឹងបង្ហាញលើគេហទំព័រ Storefront ភ្លាមៗ (Instant Sync)'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!editingProduct && onOpenMultiUpload && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenMultiUpload();
                }}
                className="px-3 py-1.5 rounded-lg bg-cyan-600/30 hover:bg-cyan-600/50 text-cyan-300 border border-cyan-500/40 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                title="Switch to Multi-Product Upload"
              >
                <i className="fa-solid fa-layer-group text-xs"></i>
                <span className="hidden sm:inline">Multi-Upload Mode</span>
              </button>
            )}

            <button
              onClick={onClose}
              className="w-9 h-9 rounded-xl bg-slate-800 text-gray-400 hover:text-white hover:bg-red-600/80 transition flex items-center justify-center cursor-pointer"
            >
              <i className="fa-solid fa-xmark text-sm"></i>
            </button>
          </div>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="overflow-y-auto p-6 sm:p-7 space-y-5 flex-1">
          {/* Real-time sync alert banner */}
          <div className="p-3 rounded-xl bg-gradient-to-r from-purple-950/60 to-cyan-950/60 border border-purple-500/30 flex items-center gap-3 text-xs text-purple-200">
            <i className="fa-solid fa-bolt text-cyan-400 text-base shrink-0"></i>
            <span>
              <strong>Auto-Sync Active:</strong> When you upload or save this item, it will immediately appear in the <strong>POS Cashier Terminal</strong> AND on the public <strong>Storefront Catalog</strong>!
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 xl:gap-8">
            {/* Left Column: Essential Product Info */}
            <div className="lg:col-span-7 space-y-4">
              {/* Steam Store Link (Optional — Disabled by Default for Unlinked Games) */}
              <div className="p-3 rounded-xl bg-gradient-to-br from-[#131c34] to-[#10172b] border border-cyan-500/35 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-cyan-300 uppercase tracking-wider flex items-center gap-1.5">
                    <i className="fa-brands fa-steam text-sm"></i>
                    <span>Steam Store Link (Optional)</span>
                  </label>

                  <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#0a0f1d] border border-purple-500/35 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={!linkToSteam}
                      onChange={(e) => {
                        const skip = e.target.checked;
                        setLinkToSteam(!skip);
                        if (skip) {
                          setFetchedSteamSpec(undefined);
                          setSteamGenres([]);
                          setSteamAutoLink('');
                          setSteamFeedback(null);
                          lastAutoFetchedAppIdRef.current = null;
                          if (extractSteamAppId(link)) {
                            setLink('');
                          }
                        }
                      }}
                      className="rounded accent-purple-500 cursor-pointer"
                    />
                    <span className="text-[11px] font-semibold text-gray-200">
                      Don&apos;t link to Steam
                    </span>
                  </label>
                </div>

                {!linkToSteam && (
                  <p className="text-[11px] text-amber-200/85 bg-amber-950/30 border border-amber-500/25 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                    <i className="fa-solid fa-link-slash text-amber-400 text-[11px] shrink-0"></i>
                    <span>
                      Not linked to Steam — your game name will NOT auto-link. Paste a Steam URL below only if you want to link this game.
                    </span>
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={steamAutoLink}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSteamAutoLink(val);
                      if (extractSteamAppId(val)) {
                        setLinkToSteam(true);
                      }
                    }}
                    placeholder="Optional: paste Steam link to auto-fill..."
                    className="flex-1 min-w-0 bg-[#0a0f1d] text-xs text-white placeholder-gray-500 rounded-xl px-3 py-2 border border-cyan-500/30 focus:border-cyan-400 outline-none"
                  />
                  <button
                    type="button"
                    disabled={isSteamFetching}
                    onClick={() => void handleFetchFromSteam('link')}
                    className="px-3.5 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-orbitron font-bold flex items-center gap-1.5 transition cursor-pointer shrink-0 whitespace-nowrap"
                  >
                    <i
                      className={`fa-solid ${
                        isSteamFetching ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'
                      } text-[11px]`}
                    ></i>
                    <span>Fetch</span>
                  </button>
                </div>

                {steamFeedback && (
                  <div
                    className={`text-[11px] px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 ${
                      steamFeedback.type === 'error'
                        ? 'bg-rose-950/60 border border-rose-500/40 text-rose-200'
                        : steamFeedback.type === 'success'
                        ? 'bg-emerald-950/60 border border-emerald-500/40 text-emerald-200'
                        : 'bg-cyan-950/60 border border-cyan-500/40 text-cyan-200'
                    }`}
                  >
                    <i
                      className={`fa-solid ${
                        steamFeedback.type === 'error'
                          ? 'fa-circle-exclamation'
                          : steamFeedback.type === 'success'
                          ? 'fa-circle-check'
                          : 'fa-spinner fa-spin'
                      } text-[11px] shrink-0`}
                    ></i>
                    <span className="leading-snug">{steamFeedback.text}</span>
                  </div>
                )}
              </div>

              {/* Product Name (No automatic guessing while typing; optional manual Find button) */}
              <div>
                <label className="block text-xs font-semibold text-gray-300 uppercase tracking-wider mb-1.5">
                  Product / Game Name <span className="text-red-400">*</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g., Black Myth: Wukong, Sekiro, Steam Account..."
                    className="flex-1 min-w-0 bg-[#131b2e] text-sm text-white placeholder-gray-500 rounded-xl px-3.5 py-2.5 border border-purple-500/30 focus:border-purple-400 focus:ring-1 focus:ring-purple-400 outline-none"
                  />
                  <button
                    type="button"
                    disabled={isSteamFetching || !name.trim()}
                    onClick={() => void handleFetchFromSteam('name')}
                    className="px-3 py-2.5 rounded-xl bg-purple-900/60 hover:bg-purple-800/80 disabled:opacity-45 text-purple-200 border border-purple-500/35 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shrink-0 whitespace-nowrap"
                    title="Optional manual search on Steam by title"
                  >
                    <i className="fa-solid fa-magnifying-glass text-[11px]"></i>
                    <span>Find</span>
                  </button>
                </div>
              </div>

              {/* Tag / Category */}
              <div>
                <label className="block text-xs font-semibold text-gray-300 uppercase tracking-wider mb-1.5">
                  Category / Tag <span className="text-red-400">*</span>
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTag('Steam Offline');
                      if (price === '0') setPrice('5.00');
                      if (!genre.trim() || genre === 'Hardware' || genre === 'Gaming Device') {
                        setGenre('Action RPG');
                      }
                    }}
                    className={`py-2 px-2 rounded-xl text-xs font-bold font-rajdhani border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      tag === 'Steam Offline'
                        ? 'bg-purple-600 text-white border-purple-400 shadow-md'
                        : 'bg-[#131b2e] text-gray-400 border-purple-900/40 hover:text-white'
                    }`}
                  >
                    <i className="fa-brands fa-steam text-xs"></i>
                    <span>Steam Offline</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTag('Steam Online');
                      if (price === '0') setPrice('10.00');
                      if (!genre.trim() || genre === 'Hardware' || genre === 'Gaming Device') {
                        setGenre('Action RPG');
                      }
                    }}
                    className={`py-2 px-2 rounded-xl text-xs font-bold font-rajdhani border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      tag === 'Steam Online'
                        ? 'bg-emerald-600 text-white border-emerald-400 shadow-md'
                        : 'bg-[#131b2e] text-gray-400 border-purple-900/40 hover:text-white'
                    }`}
                  >
                    <i className="fa-brands fa-steam text-xs"></i>
                    <span>Steam Online</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTag('Product');
                      if (price === '0') setPrice('20.00');
                      if (!genre.trim() || genre === 'Action RPG') setGenre('Hardware');
                    }}
                    className={`py-2 px-2 rounded-xl text-xs font-bold font-rajdhani border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      tag === 'Product'
                        ? 'bg-sky-600 text-white border-sky-400 shadow-md'
                        : 'bg-[#131b2e] text-gray-400 border-purple-900/40 hover:text-white'
                    }`}
                  >
                    <i className="fa-solid fa-box text-xs"></i>
                    <span>Product</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTag('Gameថែមពេលទិញ External');
                      setPrice('0');
                      if (!genre.trim() || genre === 'Hardware' || genre === 'Gaming Device') {
                        setGenre('Action RPG');
                      }
                    }}
                    className={`py-2 px-2 rounded-xl text-xs font-bold font-rajdhani border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      tag === 'Gameថែមពេលទិញ External'
                        ? 'bg-cyan-600 text-white border-cyan-400 shadow-md'
                        : 'bg-[#131b2e] text-gray-400 border-purple-900/40 hover:text-white'
                    }`}
                  >
                    <i className="fa-solid fa-gift text-xs"></i>
                    <span>External (Free)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTag('Free Game');
                      setPrice('0');
                      if (!genre.trim() || genre === 'Hardware' || genre === 'Gaming Device') {
                        setGenre('Action RPG');
                      }
                    }}
                    className={`py-2 px-2 rounded-xl text-xs font-bold font-rajdhani border transition flex items-center justify-center gap-1.5 cursor-pointer ${
                      tag === 'Free Game'
                        ? 'bg-emerald-600 text-white border-emerald-400 shadow-md'
                        : 'bg-[#131b2e] text-gray-400 border-purple-900/40 hover:text-white'
                    }`}
                  >
                    <i className="fa-solid fa-gamepad text-xs"></i>
                    <span>Free Game</span>
                  </button>
                </div>

                <div className="flex gap-2">
                  <select
                    value={
                      tag === 'Product' ||
                      tag === 'Steam Offline' ||
                      tag === 'Steam Online' ||
                      tag === 'Gameថែមពេលទិញ External' ||
                      tag === 'Free Game'
                        ? ''
                        : tag
                    }
                    onChange={(e) => {
                      const nextTag = e.target.value;
                      if (nextTag === 'CUSTOM') {
                        setTag('CUSTOM');
                      } else if (nextTag) {
                        setTag(nextTag);
                        if (nextTag === 'Gaming Accessories') setGenre('Hardware');
                        else if (nextTag === 'Software & Tools') setGenre('Software');
                      }
                    }}
                    className="flex-1 bg-[#131b2e] text-xs text-gray-300 rounded-xl px-3 py-2 border border-purple-900/40 outline-none"
                  >
                    <option value="">Other Category Types...</option>
                    <option value="Account">Account (Steam/EA/Xbox)</option>
                    <option value="Gaming Accessories">Gaming Accessories / Gear</option>
                    <option value="Software & Tools">Software &amp; Utility</option>
                    <option value="CUSTOM">Custom Tag (Type below)...</option>
                  </select>
                </div>

                {tag === 'CUSTOM' && (
                  <input
                    type="text"
                    value={customTag}
                    onChange={(e) => setCustomTag(e.target.value)}
                    placeholder="Enter custom category tag..."
                    className="mt-2 w-full bg-[#131b2e] text-xs text-white rounded-xl px-3 py-2 border border-purple-500/40 outline-none"
                  />
                )}
              </div>

              {/* Genre & Classification */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-semibold text-gray-300 uppercase tracking-wider">
                    Genre / Type
                  </label>
                  {steamGenres.length > 0 && (
                    <span className="text-[10px] text-cyan-400 font-medium">
                      Steam Linked ({steamGenres.length})
                    </span>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={genre}
                    onChange={(e) => setGenre(e.target.value)}
                    placeholder="e.g. Hardware, Accessory, Action RPG, FPS"
                    className="flex-1 min-w-0 bg-[#131b2e] text-sm text-white placeholder-gray-500 rounded-xl px-3.5 py-2 border border-purple-500/30 focus:border-cyan-400 outline-none"
                  />
                  <select
                    onChange={(e) => {
                      if (e.target.value) setGenre(e.target.value);
                    }}
                    value=""
                    className="bg-[#131b2e] text-xs text-gray-300 rounded-xl px-2.5 border border-purple-900/40 outline-none cursor-pointer"
                  >
                    <option value="">Quick Pick</option>
                    <option value="Action RPG">Action RPG</option>
                    <option value="Action Adventure">Action Adventure</option>
                    <option value="Open World">Open World</option>
                    <option value="FPS / Shooter">FPS / Shooter</option>
                    <option value="Survival Horror">Survival Horror</option>
                    <option value="Simulation">Simulation</option>
                    <option value="Strategy">Strategy</option>
                    <option value="Racing Sim">Racing Sim</option>
                    <option value="Sports">Sports</option>
                    <option value="Fighting">Fighting</option>
                    <option value="Indie">Indie</option>
                    <option value="Hardware">Hardware / Gear</option>
                    <option value="Gaming Device">Gaming Device</option>
                    <option value="Accessory">Accessory</option>
                    <option value="Software">Software</option>
                  </select>
                </div>

                {steamGenres.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-[10px] text-gray-400">Steam Genres:</span>
                    {steamGenres.map((sg) => (
                      <button
                        key={sg}
                        type="button"
                        onClick={() => setGenre(sg)}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border transition cursor-pointer ${
                          genre.toLowerCase() === sg.toLowerCase()
                            ? 'bg-cyan-600/35 text-cyan-200 border-cyan-400'
                            : 'bg-[#131b2e] text-gray-300 border-purple-500/25 hover:border-cyan-400/60 hover:text-white'
                        }`}
                      >
                        {sg}
                      </button>
                    ))}
                    {steamGenres.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setGenre(steamGenres.join(', '))}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border transition cursor-pointer ${
                          genre.toLowerCase() === steamGenres.join(', ').toLowerCase()
                            ? 'bg-purple-600/40 text-purple-200 border-purple-400'
                            : 'bg-[#131b2e] text-purple-300 border-purple-500/25 hover:border-purple-400'
                        }`}
                      >
                        All ({steamGenres.join(', ')})
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Price (USD & KHR) & Buy-in Cost */}
              <div className="bg-[#131b2e]/80 p-3.5 rounded-xl border border-purple-900/50 space-y-3">
                {/* Selling Price */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-semibold text-gray-300 uppercase tracking-wider">
                      Sell-out Price ($ USD) <span className="text-red-400">*</span>
                    </label>
                    <span className="text-xs text-cyan-400 font-rajdhani font-bold">
                      ≈ {khrPrice.toLocaleString()} ៛ KHR
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400 font-bold">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={price}
                      onChange={(e) => setPrice(e.target.value)}
                      placeholder="5.00"
                      className="w-full bg-[#0a0f1d] text-base font-orbitron font-bold text-white rounded-xl pl-8 pr-3.5 py-2 border border-purple-500/30 focus:border-cyan-400 outline-none"
                    />
                  </div>
                  {/* Fast price chips */}
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {['0.00', '1.50', '2.50', '5.00', '10.00', '20.00', '28.00'].map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setPrice(p)}
                        className="px-2 py-0.5 rounded text-[11px] bg-purple-950/60 hover:bg-purple-900 text-purple-300 border border-purple-500/20 cursor-pointer font-rajdhani font-bold"
                      >
                        {p === '0.00' ? 'Free' : `$${p}`}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Buy-in Cost Price (Price Buy in auto = 0 but i can input) */}
                <div className="pt-2 border-t border-purple-900/40">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-semibold text-emerald-300 uppercase tracking-wider flex items-center gap-1.5">
                      <i className="fa-solid fa-coins text-[11px]"></i>
                      <span>Buy-in Cost Price ($ USD)</span>
                    </label>
                    <span className="text-[10px] text-gray-400 font-mono">
                      Auto = $0.00 (Editable)
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-xs">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={costPrice}
                      onChange={(e) => setCostPrice(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-[#0a0f1d] text-sm font-mono text-emerald-300 rounded-xl pl-7 pr-3.5 py-1.5 border border-emerald-500/30 focus:border-emerald-400 outline-none"
                    />
                  </div>
                  <p className="text-[10px] text-gray-400 mt-1">
                    Used for Profit calculation in Daily Reports (Profit = Sell-out - Buy-in).
                  </p>
                </div>
              </div>

              {/* Barcode & Stock */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-semibold text-gray-300 uppercase">
                      Barcode / SKU
                    </label>
                    <button
                      type="button"
                      onClick={handleGenerateBarcode}
                      className="text-[10px] text-cyan-400 hover:underline cursor-pointer"
                    >
                      Generate
                    </button>
                  </div>
                  <input
                    type="text"
                    value={barcode}
                    onChange={(e) => setBarcode(e.target.value)}
                    placeholder="e.g., KG-849201"
                    className="w-full bg-[#131b2e] text-xs font-mono text-white rounded-xl px-3 py-2 border border-purple-500/30 outline-none"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-semibold text-gray-300 uppercase">
                      Inventory Stock
                    </label>
                    <label className="text-[10px] text-purple-300 flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isDigital}
                        onChange={(e) => setIsDigital(e.target.checked)}
                        className="rounded accent-purple-600 cursor-pointer"
                      />
                      <span>Unlimited</span>
                    </label>
                  </div>
                  <input
                    type="number"
                    min="0"
                    disabled={isDigital}
                    value={isDigital ? '' : stock}
                    onChange={(e) => setStock(e.target.value)}
                    placeholder={isDigital ? 'Digital / Unlimited' : '10'}
                    className={`w-full bg-[#131b2e] text-xs text-white rounded-xl px-3 py-2 border border-purple-500/30 outline-none ${
                      isDigital ? 'opacity-50 cursor-not-allowed' : ''
                    }`}
                  />
                </div>
              </div>
            </div>

            {/* Right Column: Image Upload & Preview */}
            <div className="lg:col-span-5 space-y-4 flex flex-col">
              <label className="block text-xs font-semibold text-gray-300 uppercase tracking-wider">
                Product Image / Cover Photo
              </label>

              {/* Cover Preview Card */}
              <div className="relative w-full aspect-[4/3] bg-[#0a0f1d] rounded-2xl overflow-hidden border-2 border-dashed border-purple-500/40 flex items-center justify-center group">
                {img && !imgError ? (
                  <img
                    src={img}
                    alt="Preview"
                    onError={() => setImgError(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="text-center p-4">
                    <i className="fa-solid fa-image text-3xl text-gray-500 mb-2"></i>
                    <p className="text-xs text-gray-400">No Image Selected</p>
                  </div>
                )}

                {/* Overlaid badges */}
                <div className="absolute top-2 left-2 bg-black/70 backdrop-blur-sm px-2.5 py-0.5 rounded-md text-[10px] font-bold text-cyan-300 border border-cyan-500/30 font-rajdhani">
                  {tag}
                </div>
                <div className="absolute bottom-2 right-2 bg-purple-600/90 backdrop-blur-sm px-2.5 py-1 rounded-md text-xs font-extrabold text-white font-orbitron shadow-md">
                  {numPrice === 0 ? 'FREE' : `$${numPrice.toFixed(2)}`}
                </div>
              </div>

              {/* Upload Buttons & Direct URL Input */}
              <div className="space-y-2.5">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileUpload}
                  accept="image/*"
                  className="hidden"
                />

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isUploadingFile}
                    className="flex-1 py-2 px-3 rounded-xl bg-purple-900/50 hover:bg-purple-800/70 border border-purple-500/40 text-purple-200 text-xs font-semibold flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <i className="fa-solid fa-arrow-up-from-bracket"></i>
                    <span>{isUploadingFile ? 'Uploading...' : 'Upload Device Image'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handlePasteUrlOrClipboard}
                    className="py-2 px-3.5 rounded-xl bg-cyan-950/60 hover:bg-cyan-900/80 border border-cyan-500/40 text-cyan-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer shadow-sm hover:shadow-cyan-500/20"
                    title="Click to paste image URL or copied image directly from clipboard"
                  >
                    <i className="fa-solid fa-paste text-cyan-400"></i>
                    <span>Paste Clipboard / URL</span>
                  </button>
                </div>

                {/* Direct Image URL Input Box */}
                <div className="bg-[#131b2e]/70 p-2.5 rounded-xl border border-purple-900/40 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] font-semibold text-gray-300 flex items-center gap-1.5">
                      <i className="fa-solid fa-link text-cyan-400 text-xs"></i>
                      <span>Or Paste Photo URL (Direct Link)</span>
                    </label>
                    {img && (
                      <button
                        type="button"
                        onClick={() => {
                          setImg('');
                          setUrlInputVal('');
                          setImgError(false);
                        }}
                        className="text-[10px] text-gray-400 hover:text-rose-400 transition cursor-pointer"
                      >
                        Clear image
                      </button>
                    )}
                  </div>

                  <div className="relative flex items-center">
                    <input
                      ref={urlInputRef}
                      type="url"
                      value={urlInputVal}
                      onChange={(e) => {
                        const val = e.target.value;
                        setUrlInputVal(val);
                        setImg(val.trim());
                        setImgError(false);
                        setValidationError(null);
                      }}
                      placeholder="Paste image link here (https://... or press Ctrl+V)"
                      className="w-full bg-[#0a0f1d] text-xs text-white placeholder-gray-500 rounded-lg pl-3 pr-20 py-2 border border-purple-500/30 focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/50 outline-none transition"
                    />
                    <button
                      type="button"
                      onClick={handlePasteUrlOrClipboard}
                      className="absolute right-1 px-2.5 py-1 rounded-md bg-cyan-600/30 hover:bg-cyan-500/50 border border-cyan-400/40 text-cyan-200 text-[11px] font-semibold flex items-center gap-1 transition cursor-pointer"
                      title="Paste from clipboard"
                    >
                      <i className="fa-solid fa-paste text-[10px]"></i>
                      <span>Paste</span>
                    </button>
                  </div>

                  {pasteFeedback && (
                    <div
                      className={`text-[11px] px-2 py-1 rounded-md flex items-center gap-1.5 ${
                        pasteFeedback.type === 'error'
                          ? 'bg-rose-950/60 border border-rose-500/40 text-rose-300'
                          : pasteFeedback.type === 'success'
                          ? 'bg-emerald-950/60 border border-emerald-500/40 text-emerald-300'
                          : 'bg-cyan-950/60 border border-cyan-500/40 text-cyan-300'
                      }`}
                    >
                      <i
                        className={`fa-solid ${
                          pasteFeedback.type === 'error'
                            ? 'fa-circle-exclamation'
                            : pasteFeedback.type === 'success'
                            ? 'fa-check'
                            : 'fa-circle-info'
                        } text-xs`}
                      ></i>
                      <span>{pasteFeedback.text}</span>
                    </div>
                  )}
                </div>

                {/* Preset Fast Image Picks */}
                <div>
                  <p className="text-[11px] text-gray-400 mb-1.5">Or pick sample cover:</p>
                  <div className="grid grid-cols-5 gap-1.5">
                    {PRESET_COVERS.map((preset) => (
                      <button
                        key={preset.name}
                        type="button"
                        onClick={() => {
                          setImg(preset.url);
                          setUrlInputVal(preset.url);
                          setImgError(false);
                          setValidationError(null);
                          if (!name) setName(preset.name);
                          if (preset.genre) setGenre(preset.genre);
                        }}
                        className="group relative aspect-video rounded-lg overflow-hidden border border-purple-900/50 hover:border-cyan-400 transition cursor-pointer"
                        title={preset.name}
                      >
                        <img
                          src={preset.url}
                          alt={preset.name}
                          className="w-full h-full object-cover group-hover:scale-110 transition duration-300"
                        />
                      </button>
                    ))}
                  </div>
                </div>

                {/* Additional Description & Link */}
                <div className="pt-1">
                  <input
                    type="text"
                    value={link}
                    onChange={(e) => {
                      const val = e.target.value;
                      setLink(val);
                      if (extractSteamAppId(val)) {
                        setSteamAutoLink(val);
                        setLinkToSteam(true);
                      }
                    }}
                    placeholder="Official Store / Steam / Telegram Download Link (Optional)"
                    className="w-full bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-xl px-3 py-1.5 border border-purple-500/20 focus:border-cyan-400 outline-none mb-2"
                  />

                  <div className="mb-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                      <label className="text-[11px] font-semibold text-sky-300 uppercase flex items-center gap-1.5">
                        <i className="fa-solid fa-circle-play text-xs"></i>
                        <span>Video Embed (YouTube / MP4 / Drive / Telegram)</span>
                      </label>
                      {(() => {
                        const parsed = parseVideoEmbedSource(telegramPostUrl, { allowGoogleDrive: true });
                        if (!telegramPostUrl.trim()) return null;
                        if (parsed?.kind === 'youtube') {
                          return (
                            <span className="text-[10px] font-semibold text-emerald-300">
                              ✓ YouTube Player Ready
                            </span>
                          );
                        }
                        if (parsed?.kind === 'gdrive') {
                          return (
                            <span className="text-[10px] font-semibold text-emerald-300">
                              ✓ Google Drive Player Ready
                            </span>
                          );
                        }
                        if (parsed?.kind === 'direct_video') {
                          return (
                            <span className="text-[10px] font-semibold text-emerald-300">
                              ✓ {parsed.label} Ready
                            </span>
                          );
                        }
                        if (parsed?.kind === 'telegram' && !parsed.telegram.isPrivateChannel) {
                          return (
                            <span className="text-[10px] font-semibold text-cyan-300">
                              ✓ Telegram @{parsed.telegram.channel}/{parsed.telegram.postId} (&lt;20MB plays inline)
                            </span>
                          );
                        }
                        if (parsed?.kind === 'telegram' && parsed.telegram.isPrivateChannel) {
                          return (
                            <span className="text-[10px] font-semibold text-amber-300">
                              Private t.me/c link (open only)
                            </span>
                          );
                        }
                        return (
                          <span className="text-[10px] font-semibold text-rose-300">
                            Paste YouTube, Drive, MP4, or t.me link
                          </span>
                        );
                      })()}
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={telegramPostUrl}
                        onChange={(e) => setTelegramPostUrl(e.target.value)}
                        placeholder="YouTube URL, Drive Video, /uploads/...mp4, ឬ https://t.me/channel/123"
                        className="flex-1 min-w-0 bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-xl px-3 py-1.5 border border-sky-500/30 focus:border-sky-400 outline-none"
                      />
                      <input
                        ref={videoInputRef}
                        type="file"
                        accept="video/mp4,video/webm,video/quicktime,video/x-m4v,video/*"
                        onChange={handleVideoFileUpload}
                        className="hidden"
                      />
                      <button
                        type="button"
                        disabled={isUploadingVideo}
                        onClick={() => videoInputRef.current?.click()}
                        className="shrink-0 px-3 py-1.5 rounded-xl bg-sky-600/25 hover:bg-sky-500/40 disabled:opacity-50 border border-sky-400/45 text-sky-200 hover:text-white text-[11px] font-semibold flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap"
                        title="Upload MP4 / WebM video directly from your computer (Max 50MB)"
                      >
                        <i className={`fa-solid ${isUploadingVideo ? 'fa-spinner fa-spin' : 'fa-cloud-arrow-up'} text-xs`}></i>
                        <span>{isUploadingVideo ? 'Uploading...' : 'Upload Video'}</span>
                      </button>
                    </div>
                  </div>

                  <RichDescriptionEditor
                    value={description}
                    onChange={setDescription}
                    label="Short Description / Links (Shows on Card & Modal)"
                    labelClassName="block text-[11px] font-semibold text-gray-300 uppercase"
                    rows={6}
                    placeholder="Short description, e.g., [ទាញយកនៅទីនេះ](https://...) ឬព័ត៌មានហ្គេម..."
                    textareaClassName="w-full bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-xl px-3 py-2 border border-purple-500/20 focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/40 outline-none leading-relaxed"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Validation Error Banner */}
          {validationError && (
            <div className="mb-3 px-3.5 py-2.5 rounded-xl bg-rose-950/80 border border-rose-500/50 text-rose-200 text-xs flex items-center gap-2 animate-in fade-in">
              <i className="fa-solid fa-triangle-exclamation text-rose-400 text-sm"></i>
              <span>{validationError}</span>
            </div>
          )}

          {/* Form Actions Footer */}
          <div className="pt-4 border-t border-purple-900/40 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-gray-300 text-xs font-bold transition cursor-pointer"
            >
              Cancel
            </button>

            <button
              type="submit"
              className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-500 hover:from-purple-500 hover:to-cyan-400 text-white font-orbitron font-bold text-xs sm:text-sm shadow-neon-purple flex items-center gap-2 cursor-pointer"
            >
              <i className="fa-solid fa-cloud-arrow-up"></i>
              <span>{editingProduct ? 'SAVE CHANGES' : 'UPLOAD & PUBLISH PRODUCT'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
