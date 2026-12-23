import { registerAllCommands, registry } from '@/commands';
import type { Tier } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { useAwareness } from '@/hooks/useAwareness';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { annotationsProvider, tiersProvider } from '@/store/factories';
import { useEffect, useState } from 'react';
// Initialize theme as a side effect of the module load so the first paint
// already has the right `dark` class on <html>.
import '@/stores/theme';
import { useUiStore } from '@/stores/ui';
import { Button } from '@/ui/button';
import { FileBar } from '@/ui/file-bar';
import { Inspector } from '@/ui/inspector';
import { CommandPalette } from '@/ui/palette';
import { ProgramMonitor } from '@/ui/program-monitor';
import { SelectionBar } from '@/ui/selection-bar';
import { ThemePicker } from '@/ui/theme-picker';
import { TierList } from '@/ui/tier-list';
import { Timeline } from '@/ui/timeline';
import { Waveform } from '@/ui/waveform';
import { UndoToast } from 'undo-toast/react';
import 'undo-toast/styles.css';

registerAllCommands();

// Phase 3.5 demo audio — drop a real file at public/sample.wav for dev runs.
// In production, this URL comes from the project's media manifest.
const DEMO_AUDIO_URL = '/sample.wav';

function exampleAnnotation(text: string, tier: string): Partial<Annotation> {
  return {
    id: crypto.randomUUID(),
    tier,
    reference: {
      kind: 'media',
      asset_id: 'sha256:demo',
      interval: { start: { v: 0, r: 24000 }, end: { v: 24000, r: 24000 } },
    },
    body: { text },
    body_schema_uri: 'annot://schema/word/v1',
    provenance: {
      was_generated_by: 'user:demo',
      was_attributed_to: 'demo',
      was_derived_from: [],
      generated_at_time: { v: 0, r: 1 },
      activity: 'create',
    },
  };
}

function App() {
  const [items, setItems] = useState<Annotation[]>([]);
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('hello');
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);
  const setLastListSize = useUiStore((s) => s.setLastListSize);
  const togglePalette = useUiStore((s) => s.togglePalette);
  const selection = useUiStore((s) => s.selection);
  const picked = useUiStore((s) => s.picked);
  const pick = useUiStore((s) => s.pick);
  const dataVersion = useUiStore((s) => s.dataVersion);
  const bumpData = useUiStore((s) => s.bumpData);
  const notice = useUiStore((s) => s.notice);
  const setNotice = useUiStore((s) => s.setNotice);

  useKeyboardShortcuts();

  // Phase 4-A: Yjs Awareness presence. Only connect against the real
  // backend — MSW doesn't proxy WebSockets. The demo project ID is fixed;
  // a multi-project UI would derive it from routing.
  const awarenessEnabled = import.meta.env.VITE_BACKEND === 'real';
  const { remote } = useAwareness({
    projectId: 'demo',
    enabled: awarenessEnabled,
  });

  // Read at the start and again whenever something wrote (dataVersion). A read that a newer one
  // overtook is dropped, or the older list could end up on screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dataVersion is the trigger.
  useEffect(() => {
    let overtaken = false;
    Promise.all([annotationsProvider.getList({}), tiersProvider.getList({})])
      .then(([annResult, tierResult]) => {
        if (overtaken) return;
        setItems(annResult.data);
        setTiers(tierResult.data);
        setLastListSize(annResult.data.length);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!overtaken) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      overtaken = true;
    };
  }, [dataVersion, setLastListSize]);

  // Create on the tier in focus (a selected tier, or the selected annotation's), else the first
  // one; a server holds no annotation on a tier it lacks, so with none there is nothing to create on.
  const createTier =
    (selection.kind === 'tier' && tiers.some((t) => t.name === selection.name) && selection.name) ||
    (selection.kind === 'annotation' && items.find((a) => a.id === selection.id)?.tier) ||
    tiers[0]?.name;

  async function handleCreate() {
    if (!createTier) return;
    try {
      await registry.execute('lacing.annotations.create', exampleAnnotation(text, createTier), {
        source: 'ui',
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <main className="min-h-screen p-6 flex flex-col gap-4 max-w-6xl mx-auto">
      <header className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">lacing</h1>
          <p className="text-muted-foreground text-sm">
            standoff, interval-keyed annotation system — phase 3 frontend
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <FileBar />
          <ThemePicker />
          <Button size="sm" variant="outline" onClick={togglePalette}>
            ⌘K Commands
          </Button>
        </div>
      </header>

      <section className="rounded-lg border p-4 flex flex-col gap-3" aria-label="Program monitor">
        <h2 className="text-sm font-medium">Program monitor</h2>
        <ProgramMonitor src={DEMO_AUDIO_URL} onAudioElement={setAudioEl} />
        <Waveform url={DEMO_AUDIO_URL} annotations={items} audioElement={audioEl} />
      </section>

      {notice && (
        <p role="alert" className="flex items-center gap-2 text-xs text-destructive">
          {notice}
          <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>
            Dismiss
          </Button>
        </p>
      )}
      <SelectionBar tiers={tiers} />
      <Timeline annotations={items} tiers={tiers} remote={remote} />

      <div className="grid grid-cols-1 lg:grid-cols-[200px_1fr_360px] gap-4">
        <TierList tiers={tiers} />

        <section className="rounded-lg border p-4 flex flex-col gap-3">
          <h2 className="text-sm font-medium">Annotations ({items.length})</h2>
          {error && <p className="text-destructive text-xs">error: {error}</p>}
          <ul className="text-xs flex flex-col gap-1" aria-label="Annotation list">
            {items.length === 0 ? (
              <li className="text-muted-foreground">none yet — create one below</li>
            ) : (
              items.map((a) => {
                const selected =
                  (selection.kind === 'annotation' && selection.id === a.id) ||
                  picked.includes(a.id);
                return (
                  <li key={a.id}>
                    <button
                      type="button"
                      className={`w-full text-left px-2 py-1 rounded hover:bg-accent hover:text-accent-foreground ${selected ? 'bg-accent text-accent-foreground' : ''}`}
                      aria-pressed={picked.length ? picked.includes(a.id) : undefined}
                      onClick={(e) => {
                        // Cmd/Ctrl-click toggles it in the multi-selection; Shift-click picks the range.
                        if (e.metaKey || e.ctrlKey || e.shiftKey) {
                          pick(a.id, e.shiftKey ? { order: items.map((x) => x.id) } : undefined);
                          return;
                        }
                        void registry.execute(
                          'lacing.selection.annotation',
                          { id: a.id },
                          { source: 'annotation-list' },
                        );
                      }}
                    >
                      <span className="font-mono">{a.tier}</span> · {String(a.body.text)}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
          <div className="flex gap-2 mt-2">
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="flex-1 rounded-md border px-2 py-1 text-sm bg-background"
            />
            <Button
              size="sm"
              onClick={handleCreate}
              disabled={!createTier}
              title={createTier ? `Create on tier ${createTier}` : 'Add a tier first'}
            >
              Create
            </Button>
            <Button size="sm" variant="outline" onClick={bumpData}>
              Refresh
            </Button>
          </div>
          {createTier ? null : (
            <p className="text-xs text-muted-foreground">
              No tier yet: add one to create annotations.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Press <kbd className="rounded border px-1">⌘K</kbd> for the command palette. Click an
            annotation to inspect; Esc clears selection. ⌘/Ctrl-click or Shift-click to select
            several, then act on them in the bar above the timeline (one Undo each). Space
            plays/pauses; J/K/L scrub.
          </p>
        </section>

        <Inspector />
      </div>

      <CommandPalette />
      <UndoToast />
    </main>
  );
}

export default App;
