import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { accountsApi } from '../../services/api';

type Preview = { url: string; fileName: string; kind: 'pdf' | 'image' | 'other' };

const kindOf = (blob: Blob, name: string): Preview['kind'] => {
  if (blob.type.includes('pdf') || /\.pdf$/i.test(name)) return 'pdf';
  if (blob.type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
  return 'other';
};

/** Opens a signed-in file inside the page. Render `preview` once; `openFile` throws when the file is missing. */
export function useFilePreview() {
  const [file, setFile] = useState<Preview | null>(null);

  useEffect(() => () => { if (file) URL.revokeObjectURL(file.url); }, [file]);
  useEffect(() => {
    if (!file) return undefined;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFile(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [file]);

  const openFile = useCallback(async (url: string, fileName: string) => {
    const blob = await accountsApi.fetchAuthFile(url);
    setFile({ url: URL.createObjectURL(blob), fileName, kind: kindOf(blob, fileName) });
  }, []);

  const preview = file
    ? createPortal(
        <div className="pf-ov" style={{ zIndex: 80 }} onClick={() => setFile(null)}>
          <div role="dialog" aria-modal="true" aria-label={file.fileName} className="pf-modal" style={{ maxWidth: 1000 }} onClick={(e) => e.stopPropagation()}>
            <div className="pf-modal-h">
              <h2 className="min-w-0 break-all">{file.fileName}</h2>
              <div className="flex gap-2">
                <a href={file.url} download={file.fileName} className="pf-x" aria-label="Download" title="Download">
                  <i className="ri-download-2-line" aria-hidden></i>
                </a>
                <button type="button" className="pf-x" aria-label="Close" onClick={() => setFile(null)}>
                  <i className="ri-close-line" aria-hidden></i>
                </button>
              </div>
            </div>
            <div className="overflow-auto bg-[#f3f8f9] p-4">
              {file.kind === 'image' ? (
                <img src={file.url} alt={file.fileName} className="mx-auto max-h-[75vh] rounded-lg" />
              ) : file.kind === 'pdf' ? (
                <iframe title={file.fileName} src={file.url} className="h-[75vh] w-full rounded-lg bg-white" />
              ) : (
                <p className="py-10 text-center text-sm text-slate-600">No preview for this file type. Use download instead.</p>
              )}
            </div>
          </div>
        </div>,
        document.body
      )
    : null;

  return { openFile, preview };
}
