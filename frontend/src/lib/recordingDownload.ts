import { downloadText } from './downloadText';

export type DownloadFormat = 'txt' | 'md' | 'pdf';

export function recordingFilename(title: string): string {
  return (
    title
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'recording'
  );
}

/** PDF creation is lazy-loaded and stays in the browser. */
export async function downloadRecording(
  title: string,
  text: string,
  format: DownloadFormat,
): Promise<void> {
  if (format !== 'pdf') {
    downloadText(title, text, format);
    return;
  }
  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ unit: 'pt', format: 'a4', compress: true });
  const width = pdf.internal.pageSize.getWidth();
  const height = pdf.internal.pageSize.getHeight();
  const margin = 44;
  const lineHeight = 17;
  pdf.setProperties({ title, creator: 'CloudScribe' });

  // Built-in PDF fonts do not cover arbitrary Unicode. Rasterize only when
  // necessary using the browser's font fallback, rather than losing characters.
  if (/[^\x09\x0A\x0D\x20-\x7E]/.test(title + text)) {
    const canvas = document.createElement('canvas');
    const scale = 2;
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('PDF rendering is unavailable.');
    context.scale(scale, scale);
    let y = margin;
    let page = 0;
    const reset = () => {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.fillStyle = '#202124';
      context.font = '12px Arial, sans-serif';
      context.textBaseline = 'top';
      y = margin;
    };
    const flush = () => {
      if (page++ > 0) pdf.addPage();
      pdf.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, width, height);
      reset();
    };
    reset();
    for (const paragraph of `${title}\n\n${text}`.split(/\r?\n/)) {
      let line = '';
      const write = (value: string) => {
        if (y + lineHeight > height - margin) flush();
        context.fillText(value, margin, y);
        y += lineHeight;
      };
      for (const word of paragraph.split(/(\s+)/)) {
        if (line && context.measureText(line + word).width > width - 2 * margin) {
          write(line.trimEnd());
          line = '';
        }
        for (const char of word) {
          if (line && context.measureText(line + char).width > width - 2 * margin) {
            write(line);
            line = '';
          }
          line += char;
        }
      }
      write(line);
    }
    flush();
  } else {
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(12);
    let y = margin;
    const lines = pdf.splitTextToSize(`${title}\n\n${text}`, width - 2 * margin) as string[];
    for (const line of lines) {
      if (y + lineHeight > height - margin) {
        pdf.addPage();
        y = margin;
      }
      pdf.text(line, margin, y);
      y += lineHeight;
    }
  }
  pdf.save(`${recordingFilename(title)}.pdf`);
}
