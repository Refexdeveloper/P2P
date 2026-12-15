import { useState } from 'react';

const MAX_MB = 10;
const sizeOf = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const isAllowed = (file: File) => file.type.startsWith('image/') || /\.(pdf|docx?)$/i.test(file.name);

/** One PDF, Word file or image, by click or by dropping it on the box. */
export default function FileDrop({
  id,
  file,
  onFile,
  error,
  prompt,
}: {
  id: string;
  file: File | null;
  onFile: (file: File | null) => void;
  error?: string;
  prompt: string;
}) {
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState('');

  const take = (next?: File) => {
    if (!next) return;
    if (!isAllowed(next)) return setProblem('Choose a PDF, Word file or image');
    if (next.size > MAX_MB * 1024 * 1024) return setProblem(`File is bigger than ${MAX_MB} MB`);
    setProblem('');
    onFile(next);
  };
  const message = problem || error;

  return (
    <div>
      <div
        className={`pf-drop ${over ? 'over' : ''} ${file ? 'has' : ''} ${message ? 'bad' : ''}`}
        onDragEnter={() => setOver(true)}
        onDragLeave={() => setOver(false)}
        onDrop={() => setOver(false)}
      >
        {/* The input covers the whole box, so clicking and dropping both land on it. */}
        <input
          id={id}
          type="file"
          accept=".pdf,.doc,.docx,image/*"
          aria-invalid={Boolean(message)}
          onChange={(e) => {
            take(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <i className={file ? 'ri-file-check-line' : 'ri-upload-cloud-2-line'} aria-hidden></i>
        <div className="min-w-0">
          <b>{file ? file.name : prompt}</b>
          <small>
            {file
              ? `${sizeOf(file.size)} · click to change`
              : `Click or drop it here. PDF, Word or image, up to ${MAX_MB} MB`}
          </small>
        </div>
      </div>
      {message ? <p className="pf-err" role="alert">{message}</p> : null}
    </div>
  );
}
