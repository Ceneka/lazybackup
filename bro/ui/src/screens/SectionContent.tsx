import { AboutCard } from '../components/AboutCard';
import type { SectionId } from '../sections';
import { MyBackups } from './MyBackups';
import { Overview } from './Overview';
import { Settings } from './Settings';

/**
 * Which component each section shows. A new section gets a case here (and an
 * entry in sections.ts).
 */
export function SectionContent({
  section,
  disconnectSignal,
  onDisconnected,
  onStopped,
  onOpenSection,
}: {
  section: SectionId;
  disconnectSignal: number;
  onDisconnected: () => void;
  onStopped: () => void;
  onOpenSection: (id: SectionId) => void;
}) {
  switch (section) {
    case 'overview':
      return <Overview onOpenMyBackups={() => onOpenSection('own')} />;
    case 'own':
      return <MyBackups />;
    case 'settings':
      return <Settings disconnectSignal={disconnectSignal} onDisconnected={onDisconnected} />;
    case 'about':
      return <AboutCard onStopped={onStopped} />;
    default:
      return null;
  }
}
