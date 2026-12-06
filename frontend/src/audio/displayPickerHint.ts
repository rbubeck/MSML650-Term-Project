/** Show help only after a long, canceled native sharing request. */
let hintTimer: ReturnType<typeof setTimeout> | undefined;
let requestGeneration = 0;

function notify(visible: boolean): void {
  if (
    typeof window === 'undefined' ||
    typeof window.dispatchEvent !== 'function' ||
    typeof CustomEvent !== 'function'
  ) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent<boolean>('cloudscribe:share-picker-hint', {
      detail: visible,
    }),
  );
}

// Optional Chromium Conditional Focus: keep CloudScribe visible after sharing.
function withCapturingFocus(options: DisplayMediaStreamOptions): DisplayMediaStreamOptions {
  type FocusController = {
    setFocusBehavior(behavior: 'focus-capturing-application' | 'no-focus-change'): void;
  };
  const Controller = (globalThis as unknown as { CaptureController?: new () => FocusController })
    .CaptureController;
  if (typeof Controller !== 'function') return options;
  try {
    const controller = new Controller();
    try {
      controller.setFocusBehavior('focus-capturing-application');
    } catch {
      controller.setFocusBehavior('no-focus-change');
    }
    const captureOptions: DisplayMediaStreamOptions = { ...options };
    return Object.assign(captureOptions, { controller });
  } catch {
    // Unsupported browsers must still be able to share audio normally.
    return options;
  }
}

export async function requestDisplayMediaWithHint(
  options: DisplayMediaStreamOptions,
): Promise<MediaStream> {
  const generation = ++requestGeneration;
  if (hintTimer !== undefined) clearTimeout(hintTimer);
  hintTimer = undefined;
  notify(false);
  const startedAt = performance.now();
  try {
    // Keep this call synchronous with the original user gesture.
    return await navigator.mediaDevices.getDisplayMedia(withCapturingFocus(options));
  } catch (error) {
    // Browsers may report either cancellation or denial as NotAllowedError.
    const name = error instanceof Error ? error.name : '';
    if (
      generation === requestGeneration &&
      (name === 'NotAllowedError' || name === 'AbortError') &&
      performance.now() - startedAt >= 30_000
    ) {
      notify(true);
      hintTimer = setTimeout(() => {
        if (generation === requestGeneration) notify(false);
        hintTimer = undefined;
      }, 10_000);
    }
    // Preserve the original error and the existing capture cleanup path.
    throw error;
  }
}
