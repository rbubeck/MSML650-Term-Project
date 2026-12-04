import { useState } from 'react';
import { Moon, Sun } from 'lucide-react';

type Theme = 'light' | 'dark';
const storageKey = 'cloudscribe.theme';

function readTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Restricted browser storage must not prevent the application from loading.
  }
  return document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light';
}

export function initializeTheme(): void {
  document.documentElement.dataset['theme'] = readTheme();
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const dark = theme === 'dark';
  const action = dark ? 'Switch to light mode' : 'Switch to dark mode';

  function toggle(): void {
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset['theme'] = next;
    setTheme(next);
    try {
      window.localStorage.setItem(storageKey, next);
    } catch {
      // Theme still works for the current page when persistence is unavailable.
    }
  }

  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      aria-label="Dark mode"
      aria-pressed={dark}
      title={action}
      onClick={toggle}
    >
      {dark ? <Moon size={18} aria-hidden="true" /> : <Sun size={18} aria-hidden="true" />}
    </button>
  );
}
