import { useEffect, useRef, useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { poApi, poPdfDownloadFileName, triggerBlobDownload } from '../../../services/api';
import { useAuth } from '../../../contexts/AuthContext';

export default function POPDFViewPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const poIdParam = searchParams.get('poId');
  const poNumber = searchParams.get('poNumber');
  const from = searchParams.get('from');
  const [po, setPO] = useState<Record<string, unknown> | null>(null);
  const [docUrl, setDocUrl] = useState<string | null>(null);
  const [metaLoading, setMetaLoading] = useState(true);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [usingHtmlPreview, setUsingHtmlPreview] = useState(false);
  const [pdfDownloading, setPdfDownloading] = useState(false);
  const [error, setError] = useState('');
  const [pdfBlob, setPdfBlob] = useState<Blob | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const objectUrls: string[] = [];
    let cancelled = false;

    const show = (blob: Blob, isHtml: boolean) => {
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      setDocUrl(url);
      setUsingHtmlPreview(isHtml);
    };

    // Show the HTML version at once; the PDF replaces it when ready.
    const loadDocument = async (poId: number) => {
      let pdfShown = false;
      const html = poApi
        .fetchDocumentHtmlBlob(poId)
        .then((blob) => {
          if (!cancelled && !pdfShown) show(blob, true);
        })
        .catch(() => {
          /* the PDF may still load */
        });
      try {
        const pdf = await poApi.fetchPdfBlob(poId);
        if (cancelled) return;
        pdfShown = true;
        setPdfBlob(pdf);
        // Someone already reading further down keeps their place.
        const scrolled = (frameRef.current?.contentWindow?.scrollY || 0) > 40;
        if (!scrolled) show(pdf, false);
      } catch {
        await html;
      }
    };

    const load = async () => {
      setPO(null);
      setMetaLoading(true);
      setPdfLoading(true);
      setUsingHtmlPreview(false);
      setPdfBlob(null);
      setError('');
      setDocUrl(null);

      try {
        const idFromUrl = Number(poIdParam);
        const early = idFromUrl > 0 ? loadDocument(idFromUrl) : null;
        let data: Record<string, unknown>;
        if (poIdParam) {
          data = (await poApi.get(idFromUrl)).data;
        } else if (poNumber) {
          data = (await poApi.getByNumber(poNumber)).data;
        } else {
          throw new Error('PO reference missing');
        }
        if (cancelled) return;
        setPO(data);
        setMetaLoading(false);
        await (early ?? loadDocument(Number(data.id)));
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load PO');
          setPO(null);
        }
      } finally {
        if (!cancelled) {
          setMetaLoading(false);
          setPdfLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      window.setTimeout(() => objectUrls.forEach((url) => URL.revokeObjectURL(url)), 2000);
    };
  }, [poIdParam, poNumber]);

  if (metaLoading && !po) {
    return (
      <div className="min-h-screen bg-gray-100 flex items-center justify-center">
        <p className="text-gray-500">Loading PO details...</p>
      </div>
    );
  }

  const goBack = () => {
    if (from === 'po-approval') {
      navigate('/scm/po-approval');
      return;
    }
    if (from === 'buyer-verify' || from === 'buyer-final-verify') {
      navigate('/scm/buyer-final-verify');
      return;
    }
    if (from === 'track-po') {
      navigate('/scm/track-po');
      return;
    }
    if (from === 'create-po') {
      navigate('/scm/create-po');
      return;
    }
    if (from === 'purchase-requests') {
      navigate('/scm/purchase-requests');
      return;
    }
    if (user?.role === 'Requester') {
      navigate('/requester/track-pr');
      return;
    }
    navigate('/scm/purchase-requests');
  };

  if (error || !po) {
    return (
      <div className="min-h-screen bg-gray-100 flex items-center justify-center">
        <div className="text-center">
          <i className="ri-file-warning-line text-6xl text-gray-400 mb-4"></i>
          <p className="text-lg text-gray-600">{error || 'Purchase Order not found'}</p>
          <button
            onClick={goBack}
            className="mt-4 px-6 py-2.5 bg-[#1E88E5] text-white rounded-lg text-sm font-medium hover:bg-[#1565C0] cursor-pointer"
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  const title = String(po.poNumber || poNumber || 'Purchase Order');
  const poId = Number(po.id);

  const handleDownload = async () => {
    if (!Number.isFinite(poId) || poId <= 0) return;
    try {
      setPdfDownloading(true);
      const blob = pdfBlob ?? (await poApi.fetchPdfBlob(poId));
      const kind = po.signedPdfPath || po.signedAt ? 'signed' : 'final';
      triggerBlobDownload(
        blob,
        poPdfDownloadFileName(String(po.poNumber || poNumber || title), kind === 'signed' ? 'signed' : 'final')
      );
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not download PDF');
    } finally {
      setPdfDownloading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-100 flex flex-col">
      <div className="bg-white border-b px-6 py-4 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-bold text-gray-900">{title}</h1>
          <p className="text-sm text-gray-500">
            {pdfLoading && usingHtmlPreview
              ? 'Showing preview — PDF is getting ready…'
              : 'PO document viewer'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={pdfDownloading || pdfLoading}
            className="px-4 py-2 bg-[#1E88E5] text-white rounded-lg text-sm font-medium hover:bg-[#1565C0] cursor-pointer disabled:opacity-50"
          >
            <i className="ri-download-2-line mr-1"></i>
            {pdfDownloading ? 'Downloading…' : 'Download PDF'}
          </button>
          <button
            onClick={goBack}
            className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50 cursor-pointer"
          >
            Back
          </button>
        </div>
      </div>
      <div className="flex-1 relative">
        {!docUrl && pdfLoading && (
          <div className="absolute inset-0 flex items-center justify-center bg-gray-100/90 z-10">
            <div className="text-center">
              <div className="w-10 h-10 border-4 border-[#1E88E5] border-t-transparent rounded-full animate-spin mx-auto mb-3" />
              <p className="text-gray-500">Loading PO document…</p>
            </div>
          </div>
        )}
        {docUrl ? (
          <iframe
            key={docUrl}
            ref={frameRef}
            title="PO Document"
            src={docUrl}
            // The HTML version contains typed-in clause text, so scripts stay off there.
            sandbox={usingHtmlPreview ? 'allow-same-origin' : undefined}
            className="w-full h-[calc(100vh-73px)] border-0 bg-white"
          />
        ) : !pdfLoading ? (
          <div className="flex items-center justify-center h-[calc(100vh-73px)] text-gray-500">
            Document could not be loaded.
          </div>
        ) : null}
      </div>
    </div>
  );
}
