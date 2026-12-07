import React, { useRef, useState } from 'react';

const LINK_TOKEN_REGEX = /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"']+)/gi;

function sanitizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function stripMarkdownLinksForTitle(text: string): string {
  return text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1 ($2)');
}

export function renderRichDescription(
  text: string,
  linkClassName = 'text-cyan-300 hover:text-cyan-200 underline decoration-cyan-400/70 underline-offset-2 font-semibold inline-flex items-center gap-1 transition-colors'
): React.ReactNode[] {
  if (!text) return [];
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let keyCounter = 0;

  const regex = new RegExp(LINK_TOKEN_REGEX.source, 'gi');
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const fullMatch = match[0];
    const mdLabel = match[2];
    const mdUrl = match[3];

    if (mdLabel && mdUrl) {
      const safeUrl = sanitizeHttpUrl(mdUrl);
      if (safeUrl) {
        nodes.push(
          <a
            key={`desc-link-${keyCounter++}`}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={linkClassName}
          >
            <span>{mdLabel}</span>
            <i className="fa-solid fa-arrow-up-right-from-square text-[9px] opacity-85 shrink-0"></i>
          </a>
        );
      } else {
        nodes.push(fullMatch);
      }
    } else {
      // Raw URL match — strip trailing punctuation if present
      const cleanRaw = fullMatch.replace(/[.,!?;:]+$/, '');
      const trailing = fullMatch.slice(cleanRaw.length);
      const safeUrl = sanitizeHttpUrl(cleanRaw);

      if (safeUrl) {
        nodes.push(
          <a
            key={`desc-link-${keyCounter++}`}
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className={linkClassName}
          >
            <span className="break-all">{cleanRaw}</span>
            <i className="fa-solid fa-arrow-up-right-from-square text-[9px] opacity-85 shrink-0"></i>
          </a>
        );
        if (trailing) nodes.push(trailing);
      } else {
        nodes.push(fullMatch);
      }
    }

    lastIndex = match.index + fullMatch.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

interface RichDescriptionEditorProps {
  value: string;
  onChange: (nextValue: string) => void;
  label?: string;
  labelClassName?: string;
  placeholder?: string;
  rows?: number;
  textareaClassName?: string;
}

export const RichDescriptionEditor: React.FC<RichDescriptionEditorProps> = ({
  value,
  onChange,
  label = 'Description',
  labelClassName = 'block text-xs font-semibold text-gray-300 uppercase',
  placeholder,
  rows = 6,
  textareaClassName = 'w-full bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-xl px-3 py-2 border border-purple-500/20 focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/40 outline-none leading-relaxed',
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [showLinkBox, setShowLinkBox] = useState(false);
  const [linkText, setLinkText] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const selectionRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });

  const handleOpenLinkBox = () => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    selectionRangeRef.current = { start, end };

    const selected = start !== end ? value.slice(start, end).trim() : '';
    setLinkText(selected);
    setLinkUrl('');
    setLinkError(null);
    setShowLinkBox((prev) => !prev);
  };

  const handleInsertLink = () => {
    const cleanLabel = linkText.trim() || 'ទាញយកនៅទីនេះ';
    let cleanUrl = linkUrl.trim();
    if (!cleanUrl) {
      setLinkError('សូមបញ្ចូល URL Link (ឧ. https://...)');
      return;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      if (/^(javascript|data|vbscript):/i.test(cleanUrl)) {
        setLinkError('URL មិនត្រឹមត្រូវទេ — សូមប្រើ https:// ឬ http://');
        return;
      }
      cleanUrl = `https://${cleanUrl}`;
    }

    const safeUrl = sanitizeHttpUrl(cleanUrl);
    if (!safeUrl) {
      setLinkError('URL មិនត្រឹមត្រូវទេ — សូមប្រើ https:// ឬ http://');
      return;
    }

    const { start, end } = selectionRangeRef.current;
    const token = `[${cleanLabel}](${safeUrl})`;
    const safeStart = Math.min(start, value.length);
    const safeEnd = Math.min(end, value.length);
    const before = value.slice(0, safeStart);
    const after = value.slice(safeEnd);
    const spacer = before && !before.endsWith(' ') && !before.endsWith('\n') && safeStart === safeEnd ? ' ' : '';
    const nextValue = `${before}${spacer}${token}${after}`;

    onChange(nextValue);
    setShowLinkBox(false);
    setLinkText('');
    setLinkUrl('');
    setLinkError(null);

    window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className={labelClassName}>{label}</label>
        <button
          type="button"
          onClick={handleOpenLinkBox}
          className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 border transition cursor-pointer ${
            showLinkBox
              ? 'bg-emerald-600 text-white border-emerald-400'
              : 'bg-emerald-950/60 hover:bg-emerald-900/75 text-emerald-300 border-emerald-500/40'
          }`}
          title="Select text or click to insert a clickable link on text"
        >
          <i className="fa-solid fa-link text-[10px]"></i>
          <span>ដាក់ Link លើ Text</span>
        </button>
      </div>

      {showLinkBox && (
        <div className="p-2.5 rounded-xl bg-[#0a1324] border border-emerald-500/40 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] font-semibold text-emerald-300 uppercase mb-1">
                Text (ពាក្យបង្ហាញ)
              </label>
              <input
                type="text"
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleInsertLink();
                  }
                }}
                placeholder="ឧ. ចុចទាញយកនៅទីនេះ"
                className="w-full bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-lg px-2.5 py-1.5 border border-slate-700 focus:border-emerald-400 outline-none"
              />
            </div>
            <div>
              <label className="block text-[10px] font-semibold text-cyan-300 uppercase mb-1">
                Link URL (https://...)
              </label>
              <input
                type="url"
                value={linkUrl}
                onChange={(e) => {
                  setLinkUrl(e.target.value);
                  setLinkError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleInsertLink();
                  }
                }}
                placeholder="https://drive.google.com/..."
                className="w-full bg-[#131b2e] text-xs text-white placeholder-gray-500 rounded-lg px-2.5 py-1.5 border border-slate-700 focus:border-cyan-400 outline-none"
              />
            </div>
          </div>

          {linkError && (
            <p className="text-[11px] text-rose-300">{linkError}</p>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowLinkBox(false)}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-gray-300 text-[11px] font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleInsertLink}
              className="px-3 py-1 rounded-lg bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <i className="fa-solid fa-plus text-[10px]"></i>
              <span>Insert Link</span>
            </button>
          </div>
        </div>
      )}

      <textarea
        ref={textareaRef}
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={textareaClassName}
      />

      <p className="text-[10px] text-gray-400">
        គន្លឹះ: ចុច <strong className="text-emerald-300">ដាក់ Link លើ Text</strong> ឬសរសេរ{' '}
        <code className="text-cyan-300">[ឈ្មោះText](https://link.com)</code> ដើម្បីឱ្យចុចបើក Link បានលើ Text។
      </p>
    </div>
  );
};
