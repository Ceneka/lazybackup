import { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { isDesktopApp, pickFolder } from '../lib/desktop';
import { formatBytes } from '../lib/format';
import type { FolderSuggestion } from '../lib/types';
import { Button, cx, Hint, Tag, TextInput } from './primitives';

/**
 * Pick a folder for the shared space: suggestions the agent finds, a typed full
 * path, and (desktop app only) a native "Browse…" dialog. The parent decides
 * when to save; this only edits `value`.
 */
export function FolderPicker({
  id,
  value,
  onChange,
  onError,
}: {
  id: string;
  value: string;
  onChange: (path: string) => void;
  onError?: (message: string) => void;
}) {
  const [folders, setFolders] = useState<FolderSuggestion[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const desktop = isDesktopApp();

  useEffect(() => {
    let alive = true;
    api<{ folders?: FolderSuggestion[] }>('/api/folders')
      .then((data) => {
        if (alive) setFolders(Array.isArray(data.folders) ? data.folders : []);
      })
      .catch((error) => {
        if (alive) setLoadError(errorMessage(error));
      });
    return () => {
      alive = false;
    };
  }, []);

  const browse = async () => {
    setBrowsing(true);
    try {
      const picked = await pickFolder(value.trim());
      if (picked) onChange(picked);
    } catch (error) {
      onError?.(errorMessage(error));
    } finally {
      setBrowsing(false);
    }
  };

  const selected = value.trim();

  return (
    <div className="grid gap-3">
      <div>
        <p id={`${id}-suggestions-label`} className="mb-2 text-sm font-semibold">
          Suggested folders
        </p>
        {folders === null && !loadError && <Hint>Looking for folders…</Hint>}
        {loadError && <Hint>{loadError}</Hint>}
        {folders !== null && folders.length === 0 && (
          <Hint>We couldn't find any folders. Type a full path below.</Hint>
        )}
        {folders !== null && folders.length > 0 && (
          <ul aria-labelledby={`${id}-suggestions-label`} className="grid gap-2">
            {folders.map((folder) => {
              const isSelected = folder.path === selected;
              return (
                <li key={folder.path}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onChange(folder.path)}
                    className={cx(
                      'grid w-full cursor-pointer gap-0.5 rounded-[10px] border px-3.5 py-2.5 text-left transition-colors',
                      isSelected
                        ? 'border-accent bg-accent-soft'
                        : 'border-line bg-panel-soft hover:border-line-strong'
                    )}
                  >
                    <span className="text-[0.93rem] font-semibold">{folder.label || folder.path}</span>
                    <span className="font-mono text-[0.78rem] break-all text-muted">{folder.path}</span>
                    <span className="flex flex-wrap items-center gap-2 text-xs text-muted">
                      <span>
                        {folder.freeBytes != null ? `${formatBytes(folder.freeBytes)} free` : 'Free space unknown'}
                      </span>
                      {!folder.writable && <Tag>Not writable</Tag>}
                      {!folder.exists && <Tag>Will be created</Tag>}
                      {folder.current && <Tag>Current</Tag>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="grid gap-1.5">
        <label htmlFor={`${id}-path`} className="text-sm font-semibold">
          Or type the full path
        </label>
        <div className="flex flex-wrap gap-2">
          <TextInput
            id={`${id}-path`}
            className="min-w-0 flex-1 font-mono text-[0.92rem]"
            spellCheck={false}
            autoComplete="off"
            placeholder="/home/you/LazyBro Share"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
          {desktop && (
            <Button variant="secondary" disabled={browsing} onClick={browse}>
              {browsing ? 'Opening…' : 'Browse…'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
