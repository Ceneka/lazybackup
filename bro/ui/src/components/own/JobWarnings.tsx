import { warningsLabel, WARNINGS_SHOWN } from '../../lib/own';

/**
 * The notes a job collected: files skipped because they vanished or were locked,
 * links not restored, names renamed. Collapsed by default; long lists are cut at
 * WARNINGS_SHOWN with a count of the rest.
 */
export function JobWarnings({ warnings, done }: { warnings: string[]; done: boolean }) {
  if (warnings.length === 0) return null;
  const count = warnings.length;
  const shown = warnings.slice(0, WARNINGS_SHOWN);
  const rest = count - shown.length;
  const summary = done ? `Done, with ${warningsLabel(count)}` : warningsLabel(count);
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-semibold">{summary}</summary>
      <ul className="mt-2 grid list-disc gap-1 pl-5 break-words text-muted">
        {shown.map((warning, index) => (
          <li key={index}>{warning}</li>
        ))}
      </ul>
      {rest > 0 && <p className="mt-1.5 text-muted">…and {rest} more.</p>}
    </details>
  );
}
