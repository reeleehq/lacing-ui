// Inspector — when an annotation is selected, show editable envelope fields
// (tier, confidence) plus a body sub-form keyed on the annotation's
// body_schema_uri. Save flows through the wrapex `lacing.annotations.update`
// command — same path the palette / AI tools use.
//
// Auto-save: 5s of edit-quiet → commit; leaving an annotation (another one, a
// tier or nothing gets selected) commits at once. Manual Save still works and
// short-circuits the timer.
//
// `Inspector` loads the selected annotation and keeps what must outlive one
// editor: the saves still running and the edits that could not be saved.
// `AnnotationEditor` holds the draft, one instance per annotation (`key`), so
// a save that ends late can never touch another annotation's draft.

import { registry } from '@/commands';
import { annotationCollection } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { annotationsProvider } from '@/store/factories';
import { useUiStore } from '@/stores/ui';
import { type BodySchemaUri, bodySchemas } from '@/types/generated';
import { Button } from '@/ui/button';
import { SchemaForm } from '@/ui/schema-form';
import { defineCollection } from '@zodal/core';
import type { CollectionDefinition } from '@zodal/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';

const AUTOSAVE_DELAY_MS = 5_000;

// Cache derived collections so SchemaForm + zodal don't re-infer on every render.
const bodyCollectionCache = new Map<string, CollectionDefinition<z.ZodObject<z.ZodRawShape>>>();

function bodyCollectionFor(uri: string): CollectionDefinition<z.ZodObject<z.ZodRawShape>> | null {
  const schema = bodySchemas[uri as BodySchemaUri];
  if (!schema) return null;
  let collection = bodyCollectionCache.get(uri);
  if (!collection) {
    collection = defineCollection(schema as z.ZodObject<z.ZodRawShape>, {});
    bodyCollectionCache.set(uri, collection);
  }
  return collection;
}

function envelopeDraft(a: Annotation): Record<string, unknown> {
  return { tier: a.tier, confidence: a.confidence ?? null };
}

function isDirty(
  annotation: Annotation,
  draft: Record<string, unknown>,
  bodyDraft: Record<string, unknown>,
): boolean {
  const env = envelopeDraft(annotation);
  if (env.tier !== draft.tier) return true;
  if ((env.confidence ?? null) !== (draft.confidence ?? null)) return true;
  // Shallow compare on body — annotations are frozen so reference equality
  // wouldn't help; JSON is fine for the sizes we deal with.
  return JSON.stringify(annotation.body) !== JSON.stringify(bodyDraft);
}

/** What the form edits: the envelope fields and the body. */
interface Draft {
  envelope: Record<string, unknown>;
  body: Record<string, unknown>;
}

/** An edit left behind by a change of selection that the server refused. */
interface UnsavedEdit {
  id: string;
  draft: Draft;
  message: string;
}

const draftOf = (a: Annotation): Draft => ({ envelope: envelopeDraft(a), body: { ...a.body } });
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Write a draft to its annotation, which may no longer be the selected one. */
async function persist(id: string, draft: Draft): Promise<void> {
  const patch = { ...draft.envelope, body: draft.body };
  // The update command needs an annotation in focus; an edit left for a tier or for nothing has none.
  if (registry.isAvailable('lacing.annotations.update')) {
    const result = await registry.execute(
      'lacing.annotations.update',
      { id, patch },
      { source: 'inspector' },
    );
    if (!result.success) throw new Error(result.message ?? 'update failed');
  } else {
    await annotationsProvider.update(id, patch as Partial<Annotation>);
  }
}

export function Inspector() {
  const selectedId = useUiStore((s) => (s.selection.kind === 'annotation' ? s.selection.id : null));
  const [annotation, setAnnotation] = useState<Annotation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<UnsavedEdit[]>([]);
  // The last save of each annotation, so that saves of one run in turn (each needs the ETag the one
  // before it got) and loading it again waits for them.
  const saves = useRef(new Map<string, Promise<unknown>>());

  const save = useCallback((id: string, draft: Draft): Promise<void> => {
    const before = saves.current.get(id) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => persist(id, draft));
    saves.current.set(id, run);
    return run;
  }, []);

  const forget = useCallback(
    (id: string) =>
      setUnsaved((all) => (all.some((u) => u.id === id) ? all.filter((u) => u.id !== id) : all)),
    [],
  );

  /** Save an edit whose editor has gone; one that is refused is kept, to go back to. */
  const saveLeft = useCallback(
    (id: string, draft: Draft) => {
      save(id, draft)
        .then(() => useUiStore.getState().bumpData())
        .catch((e: unknown) => {
          const message = messageOf(e);
          if (message.startsWith('404')) return; // deleted meanwhile: nothing left to save it on
          setUnsaved((all) => [...all.filter((u) => u.id !== id), { id, draft, message }]);
        });
    },
    [save],
  );

  useEffect(() => {
    setAnnotation(null);
    setError(null);
    if (selectedId === null) return;
    let cancelled = false;
    (async () => {
      await saves.current.get(selectedId)?.catch(() => undefined);
      return annotationsProvider.getOne(selectedId);
    })()
      .then((a) => {
        if (!cancelled) setAnnotation(a);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(messageOf(e));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const loaded = annotation && annotation.id === selectedId ? annotation : null;

  return (
    <aside
      aria-label="Inspector"
      className={
        loaded
          ? 'rounded-lg border p-4 flex flex-col gap-4'
          : 'rounded-lg border p-4 text-xs text-muted-foreground flex flex-col gap-4'
      }
    >
      <UnsavedEdits edits={unsaved.filter((u) => u.id !== selectedId)} onDiscard={forget} />
      {loaded ? (
        <AnnotationEditor
          key={loaded.id}
          loaded={loaded}
          left={unsaved.find((u) => u.id === loaded.id)}
          onRestored={forget}
          save={save}
          saveLeft={saveLeft}
        />
      ) : (
        <p>
          {selectedId === null
            ? 'Inspector — select an annotation to edit its envelope and body.'
            : error
              ? `error: ${error}`
              : 'loading…'}
        </p>
      )}
    </aside>
  );
}

function UnsavedEdits({
  edits,
  onDiscard,
}: { edits: UnsavedEdit[]; onDiscard: (id: string) => void }) {
  if (!edits.length) return null;
  return (
    <ul aria-label="Edits not saved" className="flex flex-col gap-2 text-xs">
      {edits.map((u) => (
        <li key={u.id} role="alert" className="rounded-md border p-2 flex flex-col gap-2">
          <span className="text-destructive">
            Your edit to “{String(u.draft.body.text ?? u.id)}” was not saved: {u.message}
          </span>
          <span className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void registry.execute(
                  'lacing.selection.annotation',
                  { id: u.id },
                  { source: 'inspector' },
                )
              }
            >
              Go back to it
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onDiscard(u.id)}>
              Discard
            </Button>
          </span>
        </li>
      ))}
    </ul>
  );
}

interface AnnotationEditorProps {
  loaded: Annotation;
  /** An edit of this annotation that could not be saved when it was left: the draft starts from it. */
  left: UnsavedEdit | undefined;
  onRestored: (id: string) => void;
  save: (id: string, draft: Draft) => Promise<void>;
  saveLeft: (id: string, draft: Draft) => void;
}

function AnnotationEditor({ loaded, left, onRestored, save, saveLeft }: AnnotationEditorProps) {
  const [annotation, setAnnotation] = useState(loaded);
  const [draft, setDraft] = useState<Draft>(() => left?.draft ?? draftOf(loaded));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(left?.message ?? null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const { id } = annotation;

  const bodyCollection = bodyCollectionFor(annotation.body_schema_uri);
  const dirty = isDirty(annotation, draft.envelope, draft.body);

  // The kept edit is this editor's draft now.
  useEffect(() => onRestored(id), [onRestored, id]);

  const saveNow = useCallback(async () => {
    setSaving(true);
    try {
      await save(id, draft);
      setAnnotation(await annotationsProvider.getOne(id));
      setError(null);
      setSavedAt(Date.now());
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setSaving(false);
    }
  }, [save, id, draft]);

  // Auto-save: debounce edits by AUTOSAVE_DELAY_MS, then commit through the
  // same registry path as the manual Save button.
  useEffect(() => {
    if (!dirty) return;
    const timer = setTimeout(() => void saveNow(), AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, saveNow]);

  // Leaving the annotation takes this editor away: save what is still pending.
  const pending = useRef<Draft | null>(null);
  useEffect(() => {
    pending.current = dirty ? draft : null;
  }, [dirty, draft]);
  useEffect(
    () => () => {
      if (pending.current) saveLeft(id, pending.current);
    },
    [id, saveLeft],
  );

  return (
    <>
      <header>
        <h2 className="text-sm font-medium">Inspector</h2>
        <p className="text-xs text-muted-foreground font-mono">{id}</p>
      </header>

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium uppercase text-muted-foreground">Envelope</h3>
        <SchemaForm
          collection={annotationCollection}
          values={draft.envelope}
          onChange={(field, value) =>
            setDraft((d) => ({ ...d, envelope: { ...d.envelope, [field]: value } }))
          }
          fields={['tier', 'confidence']}
        />
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium uppercase text-muted-foreground">
          Body
          <span className="ml-2 font-mono text-muted-foreground/70 normal-case">
            {annotation.body_schema_uri}
          </span>
        </h3>
        {bodyCollection ? (
          <SchemaForm
            collection={bodyCollection}
            values={draft.body}
            onChange={(field, value) =>
              setDraft((d) => ({ ...d, body: { ...d.body, [field]: value } }))
            }
          />
        ) : (
          <p className="text-xs text-destructive">
            No registered body schema for {annotation.body_schema_uri}. Run{' '}
            <code>npm run codegen</code> in the Python repo if you've added one.
          </p>
        )}
      </section>

      {error && <p className="text-destructive text-xs">error: {error}</p>}

      <div className="flex items-center gap-2">
        <Button size="sm" onClick={() => void saveNow()} disabled={saving || !dirty}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={saving || !dirty}
          onClick={() => {
            setDraft(draftOf(annotation));
            setError(null);
          }}
        >
          Reset
        </Button>
        <SaveStatus dirty={dirty} saving={saving} savedAt={savedAt} />
      </div>
    </>
  );
}

function SaveStatus({
  dirty,
  saving,
  savedAt,
}: { dirty: boolean; saving: boolean; savedAt: number | null }) {
  if (saving) return <span className="text-xs text-muted-foreground">Saving…</span>;
  if (dirty)
    return (
      <span className="text-xs text-muted-foreground">
        Unsaved — auto-saves in {AUTOSAVE_DELAY_MS / 1000}s
      </span>
    );
  if (savedAt) return <span className="text-xs text-muted-foreground">Saved</span>;
  return null;
}
