import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SectionPanel, SectionTabs, Shell } from './components/Shell';
import { StatusHeader } from './components/StatusHeader';
import { Hint } from './components/primitives';
import { getUpdate, isDesktopApp, type DesktopUpdate } from './lib/desktop';
import { DESKTOP_UPDATE_CHECK_MS, createStatusPoller, LiveContext, type LiveState } from './lib/live';
import { connectionView } from './lib/status';
import type { BroStatus } from './lib/types';
import { readStoredSection, storeSection, type SectionId } from './sections';
import { Onboarding } from './screens/Onboarding';
import { SectionContent } from './screens/SectionContent';
import { SetupScreen } from './screens/Setup';
import { Stopped } from './screens/Stopped';

const DISCONNECTED_NOTICE = 'Disconnected. You can connect again with a new invite.';

export function App() {
  const [stopped, setStopped] = useState(false);
  const [notice, setNotice] = useState('');
  const [section, setSection] = useState<SectionId>(readStoredSection);
  const [disconnectSignal, setDisconnectSignal] = useState(0);
  const [status, setStatus] = useState<BroStatus | null>(null);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdate | null>(null);
  const [inDesktopApp] = useState(() => isDesktopApp());
  const pollerRef = useRef<{ refresh: () => Promise<void> } | null>(null);

  useEffect(() => {
    if (stopped) return;
    const poller = createStatusPoller(true, setStatus);
    pollerRef.current = poller;
    return () => {
      poller.stop();
      pollerRef.current = null;
    };
  }, [stopped]);

  const refresh = useCallback(async () => {
    await pollerRef.current?.refresh();
  }, []);

  const refreshDesktopUpdate = useCallback(async () => {
    try {
      setDesktopUpdate(await getUpdate());
    } catch {
      /* keep the last answer; the next check retries */
    }
  }, []);

  useEffect(() => {
    if (!inDesktopApp || stopped) return;
    void refreshDesktopUpdate();
    const timer = window.setInterval(() => void refreshDesktopUpdate(), DESKTOP_UPDATE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [inDesktopApp, stopped, refreshDesktopUpdate]);

  const live = useMemo<LiveState>(
    () => ({ status, refresh, desktopUpdate, refreshDesktopUpdate, inDesktopApp }),
    [status, refresh, desktopUpdate, refreshDesktopUpdate, inDesktopApp]
  );

  const chooseSection = (id: SectionId) => {
    setSection(id);
    storeSection(id);
  };

  const openDisconnect = () => {
    chooseSection('settings');
    setDisconnectSignal((n) => n + 1);
  };

  const onStopped = () => {
    setStopped(true);
  };

  if (stopped) {
    return (
      <Centered width="max-w-md">
        <Stopped />
      </Centered>
    );
  }

  if (!status) {
    return (
      <Centered width="max-w-md">
        <p role="status" className="text-center">
          <Hint>Loading…</Hint>
        </p>
      </Centered>
    );
  }

  const paired = Boolean(status.config.hostBaseUrl);
  // Configs from before the guided flow have no flag; they count as done.
  const onboarding = paired && status.config.onboardingDone === false;

  let screen: ReactNode;
  if (!paired) {
    screen = (
      <Centered width="max-w-lg">
        <SetupScreen
          notice={notice}
          onConnected={() => setNotice('')}
          onStopped={onStopped}
        />
      </Centered>
    );
  } else if (onboarding) {
    screen = (
      <Centered width="max-w-xl">
        <Onboarding />
      </Centered>
    );
  } else {
    const view = connectionView(status);
    screen = (
      <Shell
        header={
          <StatusHeader
            status={status}
            view={view}
            compact={section !== 'overview'}
            onDisconnect={openDisconnect}
          />
        }
        tabs={<SectionTabs active={section} onSelect={chooseSection} />}
      >
        <SectionPanel id={section}>
          <SectionContent
            section={section}
            disconnectSignal={disconnectSignal}
            onDisconnected={() => {
              setNotice(DISCONNECTED_NOTICE);
              void refresh();
            }}
            onStopped={onStopped}
            onOpenSection={chooseSection}
          />
        </SectionPanel>
      </Shell>
    );
  }

  return <LiveContext.Provider value={live}>{screen}</LiveContext.Provider>;
}

function Centered({ width, children }: { width: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className={`w-full ${width}`}>{children}</div>
    </div>
  );
}
