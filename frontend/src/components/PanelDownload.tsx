import { ChevronDown, Download } from 'lucide-react';
import type { DownloadFormat } from '../lib/recordingDownload';

export function PanelDownload({
  label,
  defaultFormat,
  disabled = false,
  onDownload,
}: {
  label: string;
  defaultFormat: DownloadFormat;
  disabled?: boolean;
  onDownload: (format: DownloadFormat) => void;
}) {
  return (
    <div className="panel-download" role="group" aria-label={`Download ${label}`}>
      <button
        type="button"
        className="panel-download-main"
        disabled={disabled}
        title={`Download ${label} as .${defaultFormat}`}
        aria-label={`Download ${label} as .${defaultFormat}`}
        onClick={() => onDownload(defaultFormat)}
      >
        <Download size={16} aria-hidden="true" />
      </button>
      <div className="panel-download-select">
        <ChevronDown size={13} aria-hidden="true" />
        <select
          aria-label={`Choose ${label} download format`}
          title={`Choose ${label} download format`}
          disabled={disabled}
          value=""
          onChange={(event) => {
            const format = event.currentTarget.value;
            if (format === 'txt' || format === 'md' || format === 'pdf') onDownload(format);
          }}
        >
          <option value="" disabled>
            Choose format
          </option>
          <option value="txt">.txt</option>
          <option value="md">.md</option>
          <option value="pdf">.pdf</option>
        </select>
      </div>
    </div>
  );
}
