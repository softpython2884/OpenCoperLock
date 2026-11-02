'use client';

/**
 * Full-screen, in-app preview for a single file. Server files are STREAMED straight from their URL
 * (the API supports byte ranges): a video or song starts within a second and can be seeked, an image
 * is shown from a light on-screen rendition, and a PDF loads page by page — nothing has to download
 * in full first. Zero-Knowledge files arrive as an already-decrypted Blob and are shown from it.
 * Anything without an inline preview (Office docs, archives, ...) falls back to a download button.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Loader2, X, Maximize2 } from 'lucide-react';
import { fileVisual, isEditableText, previewKind } from '@/lib/fileType';
import { withQuery } from '@/lib/media';
import { PdfCanvas } from '@/components/PdfCanvas';
import { TextDocument } from '@/components/TextDocument';
import { useT } from '@/lib/i18n';
import { formatBytes } from '@opencoperlock/shared/client';

/** Inline text is capped to keep the DOM light; bigger files are fetched with a byte range. */
const TEXT_LIMIT = 2_000_000;

export interface ViewerSource {
  name: string;
  mime?: string;
  sizeBytes: number;
  /** Server file: a credentialed URL (attachment download; `inline=1` is added for viewing). */
  url?: string;
  /** Optional light on-screen rendition for big images (the "Original" button loads `url`). */
  previewUrl?: string;
  /** Already-decrypted bytes (Zero-Knowledge files). */
  blob?: Blob;
  /** Optional explicit download handler (e.g. ZK decrypt-and-save). */
  onDownload?: () => void;
  /** When set, text files become editable; called with the new contents to persist. */
  onSave?: (text: string) => Promise<void>;
}

export function FileViewer({ source, onClose }: { source: ViewerSource; onClose: () => void }) {
  const { t } = useT();
  const kind = previewKind(source.name, source.mime);
  const streamed = !source.blob && !!source.url && kind !== 'text' && kind !== 'none';
  const inlineUrl = source.url ? withQuery(source.url, 'inline=1') : undefined;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [dataBlob, setDataBlob] = useState<Blob | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(kind !== 'none' && (!streamed || kind === 'image'));
  const [original, setOriginal] = useState(!source.previewUrl);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Only Blob sources and text need fetching here; streamed media is loaded by the element itself.
  useEffect(() => {
    if (kind === 'none' || streamed) return;
    let url: string | null = null;
    let cancelled = false;
    (async () => {
      try {
        let blob = source.blob;
        if (!blob) {
          const big = source.sizeBytes > TEXT_LIMIT;
          const res = await fetch(source.url!, {
            credentials: 'include',
            headers: big ? { Range: `bytes=0-${TEXT_LIMIT - 1}` } : undefined,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          blob = await res.blob();
        }
        if (cancelled) return;
        setDataBlob(blob);
        if (kind === 'text') {
          setText(await blob.slice(0, TEXT_LIMIT).text());
        } else if (kind === 'image' || kind === 'video' || kind === 'audio') {
          url = URL.createObjectURL(blob);
          setObjectUrl(url);
        }
        // PDFs are rendered from the Blob by <PdfCanvas>.
      } catch {
        if (!cancelled) setError(t('viewer.unavailable'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source.url, source.blob, kind, streamed]);

  const visual = fileVisual(source.name, source.mime);
  const mediaSrc = streamed ? inlineUrl! : objectUrl;
  const imageSrc = streamed && !original && source.previewUrl ? source.previewUrl : mediaSrc;
  const mediaFailed = () => setError(t('viewer.unsupportedMedia'));

  return createPortal(
    <div className="fixed inset-0 z-[90] flex flex-col bg-black/80 backdrop-blur-sm" onMouseDown={onClose}>
      {/* Top bar */}
      <div
        className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ${visual.bg} ${visual.color}`}>
            <visual.Icon size={18} />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-zinc-100">{source.name}</p>
            <p className="text-xs text-zinc-500">
              {visual.label} · {formatBytes(source.sizeBytes)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {kind === 'image' && streamed && !original && !error && (
            <button
              className="btn-ghost"
              title={t('viewer.originalHint')}
              onClick={() => {
                setLoading(true);
                setOriginal(true);
              }}
            >
              <Maximize2 size={16} /> {t('viewer.original')}
            </button>
          )}
          <DownloadButton source={source} />
          <button
            className="rounded-lg p-2 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
            onClick={onClose}
            title={t('viewer.close')}
          >
            <X size={18} />
          </button>
        </div>
      </div>

      {/* Body */}
      <div
        className="relative flex flex-1 items-center justify-center overflow-auto p-4"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {error ? (
          <Fallback visual={visual} message={error} source={source} />
        ) : kind === 'image' && imageSrc ? (
          <>
            {loading && <Loader2 className="absolute animate-spin text-zinc-500" size={28} />}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              key={imageSrc}
              src={imageSrc}
              alt={source.name}
              decoding="async"
              onLoad={() => setLoading(false)}
              onError={() => {
                // The light preview failed (unusual format): fall back to the original once.
                if (!original) {
                  setOriginal(true);
                } else {
                  setLoading(false);
                  mediaFailed();
                }
              }}
              className={`max-h-full max-w-full rounded-lg object-contain transition-opacity ${loading ? 'opacity-0' : 'opacity-100'}`}
            />
          </>
        ) : loading ? (
          <Loader2 className="animate-spin text-zinc-500" size={28} />
        ) : kind === 'pdf' && (streamed || dataBlob) ? (
          <div className="h-full w-full self-stretch">
            <PdfCanvas
              url={streamed ? inlineUrl : undefined}
              blob={streamed ? undefined : dataBlob ?? undefined}
              onFail={() => setError(t('viewer.pdfUnavailable'))}
            />
          </div>
        ) : kind === 'video' && mediaSrc ? (
          <video
            src={mediaSrc}
            controls
            autoPlay
            playsInline
            preload="metadata"
            onError={mediaFailed}
            className="max-h-full max-w-full rounded-lg"
          />
        ) : kind === 'audio' && mediaSrc ? (
          <audio src={mediaSrc} controls autoPlay preload="metadata" onError={mediaFailed} className="w-full max-w-lg" />
        ) : kind === 'text' && text !== null ? (
          <TextDocument
            name={source.name}
            mime={source.mime}
            initialText={text}
            // A file bigger than what we loaded must not be saved back truncated.
            editable={!!source.onSave && isEditableText(source.name, source.mime) && source.sizeBytes <= TEXT_LIMIT}
            onSave={source.onSave}
          />
        ) : (
          <Fallback visual={visual} message={t('viewer.noPreview')} source={source} />
        )}
      </div>
    </div>,
    document.body,
  );
}

function Fallback({
  visual,
  message,
  source,
}: {
  visual: ReturnType<typeof fileVisual>;
  message: string;
  source: ViewerSource;
}) {
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <span className={`grid h-16 w-16 place-items-center rounded-2xl ${visual.bg} ${visual.color}`}>
        <visual.Icon size={30} />
      </span>
      <p className="max-w-sm text-sm text-zinc-400">{message}</p>
      <DownloadButton source={source} primary />
    </div>
  );
}

function DownloadButton({ source, primary }: { source: ViewerSource; primary?: boolean }) {
  const { t } = useT();
  const cls = primary ? 'btn-primary' : 'btn-ghost';
  if (source.onDownload) {
    return (
      <button className={cls} onClick={source.onDownload}>
        <Download size={16} /> {t('common.download')}
      </button>
    );
  }
  return (
    <a className={cls} href={source.url} download={source.name}>
      <Download size={16} /> {t('common.download')}
    </a>
  );
}
