import React, { useEffect, useMemo, useRef, useState } from 'react';

export type ParsedTelegramPost =
  | {
      isPrivateChannel: false;
      channel: string;
      postId: string;
      postPath: string;
      canonicalUrl: string;
      embedUrl: string;
    }
  | {
      isPrivateChannel: true;
      canonicalUrl: string;
    };

export type ParsedVideoEmbedSource =
  | {
      kind: 'youtube';
      videoId: string;
      embedUrl: string;
      canonicalUrl: string;
      label: string;
    }
  | {
      kind: 'gdrive';
      fileId: string;
      embedUrl: string;
      canonicalUrl: string;
      label: string;
    }
  | {
      kind: 'direct_video';
      videoUrl: string;
      canonicalUrl: string;
      label: string;
    }
  | {
      kind: 'telegram';
      telegram: ParsedTelegramPost;
      canonicalUrl: string;
      label: string;
    };

const RESERVED_TG_PATHS = new Set([
  'c',
  's',
  'addstickers',
  'addemoji',
  'joinchat',
  'proxy',
  'socks',
  'share',
  'iv',
  'bg',
  'setlanguage',
  'addtheme',
  'addlist',
  'boost',
]);

export function parseTelegramPostUrl(rawUrl?: string | null): ParsedTelegramPost | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let cleaned = rawUrl.trim();
  if (!cleaned) return null;

  if (!/^https?:\/\//i.test(cleaned)) {
    if (/^(?:t\.me|telegram\.me)\//i.test(cleaned)) {
      cleaned = `https://${cleaned}`;
    } else {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 't.me' && host !== 'telegram.me') {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;

  if (
    segments[0].toLowerCase() === 'c' &&
    segments.length >= 3 &&
    /^\d+$/.test(segments[1]) &&
    /^\d+$/.test(segments[2])
  ) {
    return {
      isPrivateChannel: true,
      canonicalUrl: `https://t.me/c/${segments[1]}/${segments[2]}`,
    };
  }

  let channel = segments[0];
  let postId = segments[1];
  if (segments[0].toLowerCase() === 's' && segments.length >= 3) {
    channel = segments[1];
    postId = segments[2];
  }

  if (RESERVED_TG_PATHS.has(channel.toLowerCase())) return null;
  if (!/^[a-zA-Z0-9_]{3,64}$/.test(channel)) return null;
  if (!/^\d+$/.test(postId)) return null;

  const postPath = `${channel}/${postId}`;
  const canonicalUrl = `https://t.me/${postPath}`;
  return {
    isPrivateChannel: false,
    channel,
    postId,
    postPath,
    canonicalUrl,
    embedUrl: `${canonicalUrl}?embed=1&dark=1`,
  };
}

export function extractYouTubeVideoId(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i
  );
  return match?.[1] || null;
}

export function extractGoogleDriveFileId(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const fileMatch = trimmed.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/i);
  if (fileMatch?.[1]) return fileMatch[1];
  const openMatch = trimmed.match(/drive\.google\.com\/open\?(?:.*&)?id=([A-Za-z0-9_-]{10,})/i);
  return openMatch?.[1] || null;
}

export function isDirectVideoUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^data:video\//i.test(trimmed)) return true;
  if (/^\/uploads\/.*\.(?:mp4|webm|ogg|mov|m4v)(?:\?.*)?$/i.test(trimmed)) return true;
  if (/^https?:\/\/.+\.(?:mp4|webm|ogg|mov|m4v)(?:\?.*)?$/i.test(trimmed)) return true;
  if (/^\/uploads\//i.test(trimmed)) return true;
  return false;
}

export function parseVideoEmbedSource(
  rawUrl?: string | null,
  options: { allowGoogleDrive?: boolean } = {}
): ParsedVideoEmbedSource | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const ytId = extractYouTubeVideoId(trimmed);
  if (ytId) {
    return {
      kind: 'youtube',
      videoId: ytId,
      embedUrl: `https://www.youtube.com/embed/${ytId}?rel=0&modestbranding=1&playsinline=1`,
      canonicalUrl: `https://www.youtube.com/watch?v=${ytId}`,
      label: `YouTube Video (${ytId})`,
    };
  }

  if (options.allowGoogleDrive) {
    const driveId = extractGoogleDriveFileId(trimmed);
    if (driveId) {
      return {
        kind: 'gdrive',
        fileId: driveId,
        embedUrl: `https://drive.google.com/file/d/${driveId}/preview`,
        canonicalUrl: `https://drive.google.com/file/d/${driveId}/view`,
        label: 'Google Drive Video',
      };
    }
  }

  if (isDirectVideoUrl(trimmed)) {
    return {
      kind: 'direct_video',
      videoUrl: trimmed,
      canonicalUrl: trimmed,
      label: trimmed.startsWith('/uploads/') ? 'Uploaded HD Video' : 'Direct MP4 Video',
    };
  }

  const tg = parseTelegramPostUrl(trimmed);
  if (tg) {
    return {
      kind: 'telegram',
      telegram: tg,
      canonicalUrl: tg.canonicalUrl,
      label: tg.isPrivateChannel ? 'Telegram Private Post' : `@${tg.channel} · Post #${tg.postId}`,
    };
  }

  return null;
}

const TELEGRAM_URL_IN_TEXT_REGEX =
  /https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:(?:c\/\d+|s\/[a-zA-Z0-9_]+|[a-zA-Z0-9_]+)\/\d+)[^\s)>\]"'`]*/gi;

const YOUTUBE_URL_IN_TEXT_REGEX =
  /https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?[^\s)>\]"'`]+|shorts\/[^\s)>\]"'`]+|live\/[^\s)>\]"'`]+)|youtu\.be\/[^\s)>\]"'`]+)/gi;

export function extractFirstTelegramPostFromText(text?: string | null): string | null {
  if (!text || typeof text !== 'string') return null;
  const regex = new RegExp(TELEGRAM_URL_IN_TEXT_REGEX.source, 'gi');
  let match: RegExpExecArray | null;
  let privateFallback: string | null = null;

  while ((match = regex.exec(text)) !== null) {
    const cleanMatch = match[0].replace(/[.,!?;:]+$/, '');
    const parsed = parseTelegramPostUrl(cleanMatch);
    if (!parsed) continue;
    if (!parsed.isPrivateChannel) {
      return parsed.canonicalUrl;
    }
    if (!privateFallback) {
      privateFallback = parsed.canonicalUrl;
    }
  }

  if (privateFallback) return privateFallback;

  const ytRegex = new RegExp(YOUTUBE_URL_IN_TEXT_REGEX.source, 'gi');
  const ytMatch = ytRegex.exec(text);
  if (ytMatch?.[0]) {
    const cleanYt = ytMatch[0].replace(/[.,!?;:]+$/, '');
    if (extractYouTubeVideoId(cleanYt)) return cleanYt;
  }

  return null;
}

export function resolveGameTelegramPostUrl(game?: {
  telegramPostUrl?: string;
  link?: string;
  description?: string;
} | null): string | null {
  if (!game) return null;

  const explicit = parseVideoEmbedSource(game.telegramPostUrl, { allowGoogleDrive: true });
  if (explicit) return explicit.canonicalUrl;

  const fromLink = parseVideoEmbedSource(game.link, { allowGoogleDrive: false });
  if (fromLink) return fromLink.canonicalUrl;

  const fromDesc = extractFirstTelegramPostFromText(game.description);
  if (fromDesc) return fromDesc;

  return null;
}

interface TelegramResolvedVideo {
  videoUrl: string | null;
  thumbnailUrl: string | null;
  duration: string | null;
  tooBig: boolean;
  authorName: string | null;
}

interface TelegramPostEmbedProps {
  postUrl: string;
  title?: string;
}

export const TelegramPostEmbed: React.FC<TelegramPostEmbedProps> = ({ postUrl, title }) => {
  const widgetContainerRef = useRef<HTMLDivElement>(null);
  const source = useMemo(
    () => parseVideoEmbedSource(postUrl, { allowGoogleDrive: true }),
    [postUrl]
  );

  const [tgState, setTgState] = useState<{
    status: 'idle' | 'loading' | 'direct_mp4' | 'too_big' | 'widget';
    data?: TelegramResolvedVideo;
  }>({ status: 'idle' });
  const [widgetLoading, setWidgetLoading] = useState(false);

  // Inspect public Telegram post via server endpoint to extract playable MP4 stream or detect >20MB limit
  useEffect(() => {
    if (!source || source.kind !== 'telegram' || source.telegram.isPrivateChannel) {
      setTgState({ status: 'idle' });
      return;
    }

    let cancelled = false;
    setTgState({ status: 'loading' });

    fetch(`/api/telegram-video?url=${encodeURIComponent(source.canonicalUrl)}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as TelegramResolvedVideo;
      })
      .then((data) => {
        if (cancelled) return;
        if (data.videoUrl) {
          setTgState({ status: 'direct_mp4', data });
        } else if (data.tooBig) {
          setTgState({ status: 'too_big', data });
        } else {
          setTgState({ status: 'widget', data });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTgState({ status: 'widget' });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [source]);

  // Mount official Telegram widget ONLY when falling back to widget mode (text/photo post or backend unavailable)
  useEffect(() => {
    const container = widgetContainerRef.current;
    if (!container) return;
    container.innerHTML = '';

    if (
      !source ||
      source.kind !== 'telegram' ||
      source.telegram.isPrivateChannel ||
      tgState.status !== 'widget'
    ) {
      setWidgetLoading(false);
      return;
    }

    setWidgetLoading(true);
    let settled = false;
    const finishLoading = () => {
      if (settled) return;
      settled = true;
      setWidgetLoading(false);
    };

    const observer = new MutationObserver(() => {
      const iframe = container.querySelector('iframe');
      if (iframe) {
        iframe.style.width = '100%';
        iframe.style.maxWidth = '100%';
        iframe.style.borderRadius = '10px';
        iframe.addEventListener('load', finishLoading, { once: true });
      }
    });
    observer.observe(container, { childList: true, subtree: true });

    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://telegram.org/js/telegram-widget.js?22';
    script.setAttribute('data-telegram-post', source.telegram.postPath);
    script.setAttribute('data-width', '100%');
    script.setAttribute('data-dark', '1');
    script.setAttribute('data-userpic', 'true');
    script.setAttribute('data-color', '29B6F6');
    script.onerror = finishLoading;

    container.appendChild(script);
    const safetyTimer = window.setTimeout(finishLoading, 4000);

    return () => {
      window.clearTimeout(safetyTimer);
      observer.disconnect();
      container.innerHTML = '';
    };
  }, [source, tgState.status]);

  if (!source) return null;

  const isYouTube = source.kind === 'youtube';
  const isDrive = source.kind === 'gdrive';
  const isDirectVideo = source.kind === 'direct_video';
  const isTelegram = source.kind === 'telegram';

  const headerIcon = isYouTube
    ? 'fa-brands fa-youtube'
    : isDrive
    ? 'fa-brands fa-google-drive'
    : isDirectVideo
    ? 'fa-solid fa-film'
    : 'fa-brands fa-telegram';

  const headerTitle =
    title ||
    (isYouTube
      ? 'YouTube Video Player'
      : isDrive
      ? 'Google Drive Video Player'
      : isDirectVideo
      ? 'Video Preview Player'
      : 'Telegram Post Video');

  return (
    <div className="rounded-xl border border-sky-500/35 bg-[#0c1427] overflow-hidden shadow-lg shadow-sky-950/30">
      {/* Header Strip */}
      <div className="px-4 py-2.5 bg-[#101a32] border-b border-sky-500/25 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 border ${
              isYouTube
                ? 'bg-rose-500/20 border-rose-400/40 text-rose-300'
                : isDirectVideo
                ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300'
                : 'bg-sky-500/20 border-sky-400/40 text-sky-300'
            }`}
          >
            <i className={`${headerIcon} text-sm`}></i>
          </div>
          <div className="min-w-0">
            <h4 className="font-orbitron font-bold text-xs text-white uppercase tracking-wider truncate">
              {headerTitle}
            </h4>
            <p className="text-[11px] text-sky-300/85 truncate font-mono">{source.label}</p>
          </div>
        </div>

        <a
          href={source.canonicalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="px-2.5 py-1 rounded-lg bg-sky-600/25 hover:bg-sky-500/40 border border-sky-400/40 text-sky-200 hover:text-white text-[11px] font-semibold inline-flex items-center gap-1.5 transition whitespace-nowrap"
        >
          <i className={`${headerIcon} text-xs`}></i>
          <span>{isTelegram ? 'Open in Telegram' : 'Open Source'}</span>
          <i className="fa-solid fa-arrow-up-right-from-square text-[9px]"></i>
        </a>
      </div>

      {/* Player Body */}
      <div className="p-3 sm:p-4 bg-[#070b16]">
        {/* YouTube Player */}
        {isYouTube && (
          <div className="relative w-full aspect-video rounded-xl overflow-hidden bg-black border border-white/10 shadow-xl">
            <iframe
              src={source.embedUrl}
              title={headerTitle}
              className="w-full h-full border-0"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              allowFullScreen
            />
          </div>
        )}

        {/* Google Drive Video Player */}
        {isDrive && (
          <div className="relative w-full aspect-video rounded-xl overflow-hidden bg-black border border-white/10 shadow-xl">
            <iframe
              src={source.embedUrl}
              title={headerTitle}
              className="w-full h-full border-0"
              allow="autoplay; fullscreen"
              allowFullScreen
            />
          </div>
        )}

        {/* Direct / Uploaded MP4 Video Player (YouTube-style native controls) */}
        {isDirectVideo && (
          <div className="relative w-full aspect-video rounded-xl overflow-hidden bg-black border border-white/10 shadow-xl">
            <video
              src={source.videoUrl}
              controls
              playsInline
              preload="metadata"
              className="w-full h-full object-contain bg-black"
            />
          </div>
        )}

        {/* Telegram Source */}
        {isTelegram && source.telegram.isPrivateChannel && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-950/25 p-4 text-center space-y-2.5">
            <i className="fa-solid fa-lock text-amber-300 text-lg"></i>
            <p className="text-xs text-amber-200 font-medium leading-relaxed">
              តំណភ្ជាប់ Private Channel (<code className="text-amber-100">t.me/c/...</code>) មិនអាច Embed វីដេអូលើ Website ផ្ទាល់បានទេ។ សូមប្រើ Public Channel Link, YouTube Link ឬ Upload Video ផ្ទាល់។
            </p>
            <a
              href={source.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold transition"
            >
              <i className="fa-brands fa-telegram"></i>
              <span>Watch on Telegram</span>
            </a>
          </div>
        )}

        {isTelegram && !source.telegram.isPrivateChannel && tgState.status === 'loading' && (
          <div className="flex flex-col items-center justify-center py-10 gap-2.5 text-center">
            <div className="w-8 h-8 rounded-full border-2 border-sky-500/30 border-t-sky-400 animate-spin" />
            <p className="text-[11px] text-gray-400">
              Loading video stream from{' '}
              <span className="text-sky-300">
                @{source.telegram.channel}/{source.telegram.postId}
              </span>
              ...
            </p>
          </div>
        )}

        {/* Playable Telegram MP4 extracted directly into YouTube-style widescreen HTML5 player! */}
        {isTelegram &&
          !source.telegram.isPrivateChannel &&
          tgState.status === 'direct_mp4' &&
          tgState.data?.videoUrl && (
            <div className="space-y-2">
              <div className="relative w-full aspect-video rounded-xl overflow-hidden bg-black border border-white/10 shadow-xl">
                <video
                  src={tgState.data.videoUrl}
                  poster={tgState.data.thumbnailUrl || undefined}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full h-full object-contain bg-black"
                />
              </div>
              <p className="text-[11px] text-emerald-300/90 flex items-center gap-1.5">
                <i className="fa-solid fa-circle-play text-xs"></i>
                <span>Playing Telegram video inline — click Play directly on the video above.</span>
              </p>
            </div>
          )}

        {/* Telegram >20MB "Media is too big" Explanation & Direct Action Card */}
        {isTelegram &&
          !source.telegram.isPrivateChannel &&
          tgState.status === 'too_big' && (
            <div className="space-y-3">
              <div className="relative w-full aspect-video max-h-[340px] rounded-xl overflow-hidden bg-[#050811] border border-amber-500/35 flex items-center justify-center">
                {tgState.data?.thumbnailUrl && (
                  <img
                    src={tgState.data.thumbnailUrl}
                    alt="Telegram video preview"
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 w-full h-full object-cover opacity-35 blur-[2px]"
                  />
                )}
                <div className="relative z-10 p-4 sm:p-6 text-center max-w-lg space-y-3">
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[11px] font-bold">
                    <i className="fa-solid fa-triangle-exclamation"></i>
                    <span>
                      Telegram Limit: Media is too big
                      {tgState.data?.duration ? ` (${tgState.data.duration})` : ''}
                    </span>
                  </div>
                  <p className="text-xs text-gray-100 leading-relaxed drop-shadow">
                    Telegram បិទមិនឱ្យ Play វីដេអូលើ Website ផ្ទាល់ទេសម្រាប់ File ធំជាង ~20MB។
                    ដើម្បីចុច Play លើ Website ដូច YouTube បាន៖ សូម{' '}
                    <strong className="text-emerald-300">Upload Video ផ្ទាល់ (Max 50MB)</strong>{' '}
                    ឬដាក់ Link <strong className="text-rose-300">YouTube (Unlisted)</strong> /{' '}
                    <strong className="text-cyan-300">Google Drive</strong> ក្នុង Admin។
                  </p>
                  <a
                    href={source.canonicalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold shadow-lg transition"
                  >
                    <i className="fa-brands fa-telegram text-sm"></i>
                    <span>View Video in Telegram</span>
                    <i className="fa-solid fa-arrow-up-right-from-square text-[10px]"></i>
                  </a>
                </div>
              </div>
            </div>
          )}

        {/* Fallback Official Telegram Widget */}
        {isTelegram && !source.telegram.isPrivateChannel && tgState.status === 'widget' && (
          <div className="relative w-full max-w-xl mx-auto">
            {widgetLoading && (
              <div className="flex flex-col items-center justify-center py-8 gap-2 text-center">
                <div className="w-8 h-8 rounded-full border-2 border-sky-500/30 border-t-sky-400 animate-spin" />
                <p className="text-[11px] text-gray-400">
                  Loading Telegram post{' '}
                  <span className="text-sky-300">
                    @{source.telegram.channel}/{source.telegram.postId}
                  </span>
                  ...
                </p>
              </div>
            )}
            <div
              ref={widgetContainerRef}
              className={`w-full flex justify-center transition-opacity duration-200 ${
                widgetLoading ? 'opacity-0 max-h-0 overflow-hidden' : 'opacity-100'
              }`}
            />
          </div>
        )}
      </div>
    </div>
  );
};
