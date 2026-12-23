// Inspector — when an annotation is selected, show editable envelope fields
// (tier, confidence) plus a body sub-form keyed on the annotation's
// body_schema_uri. Save flows through the wrapex `lacing.annotations.update`
// command — same path the palette / AI tools use.
//
// Auto-save: 5s of edit-quiet → commit; leaving an annotation (another one, a
// tier or nothing gets selected) commits at once. Manual Save still works and
// short-circuits the timer.
//
// `Inspector` holds the selected annotation as last read, and what must outlive
// one editor: the saves still running and the edits that could not be saved.
// `AnnotationEditor` holds the edited fields, one instance per annotation
// (`key`), so a save that ends late never touches another annotation's edits
// and reading the annotation again never touches its own.

import { registry } from '@/commands';
import { annotationCollection } from '@/domain/collections';
import type { Annotation } from '@/domain/envelope';
import { cn } from '@/lib/utils';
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

/** The fields changed in the form, and only those: a save must not put back what others changed. */
interface Edits {
  envelope: Record<string, unknown>;
  body: Record<string, unknown>;
}

const NO_EDITS: Edits = { envelope: {}, body: {} };

/** An edit left behind by a change of selection that could not be saved. */
interface UnsavedEdit {
  id: string;
  /** The annotation's text, to name it by. */
  label: string;
  edits: Edits;
  message: string;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The annotation was changed elsewhere since it was read; saving again would write over that. */
const isConflict = (message: string | null) => message?.startsWith('412') ?? false;
const isGone = (message: string) => message.startsWith('404');

/** The form's values: the edits over the annotation. */
const valuesOf = (a: Annotation, edits: Edits): Edits => ({
  envelope: { tier: a.tier, confidence: a.confidence ?? null, ...edits.envelope },
  body: { ...a.body, ...edits.body },
});

const isDirty = (a: Annotation, edits: Edits) =>
  JSON.stringify(valuesOf(a, edits)) !== JSON.stringify(valuesOf(a, NO_EDITS));

/** `edits` without those that `sent` held as they still are: what was typed while it was saved. */
const without = (edits: Edits, sent: Edits): Edits => {
  const rest = (now: Record<string, unknown>, then: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(now).filter(([k, v]) => !(k in then && then[k] === v)));
  return {
    envelope: rest(edits.envelope, sent.envelope),
    body: rest(edits.body, sent.body),
  };
};

/** Write edits to their annotation, which may no longer be the selected one, and return it as stored. */
async function persist(id: string, annotation: Annotation, edits: Edits): Promise<Annotation> {
  const patch: Record<string, unknown> = { ...edits.envelope };
  if (Object.keys(edits.body).length) patch.body = { ...annotation.body, ...edits.body };
  // The update command needs an annotation in focus; an edit left for a tier or for nothing has none.
  if (!registry.isAvailable('lacing.annotations.update'))
    return annotationsProvider.update(id, patch as Partial<Annotation>);
  const result = await registry.execute(
    'lacing.annotations.update',
    { id, patch },
    { source: 'inspector' },
  );
  if (!result.success) throw new Error(result.message ?? 'update failed');
  return result.data as Annotation;
}

type Save = (id: string, annotation: Annotation, edits: Edits) => Promise<void>;

export function Inspector() {
  const selection = useUiStore((s) => s.selection);
  const selectedId = selection.kind === 'annotation' ? selection.id : null;
  const dataVersion = useUiStore((s) => s.dataVersion);
  const [loaded, setLoaded] = useState<{ id: string; annotation: Annotation } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState<UnsavedEdit[]>([]);
  // The save running for each annotation, so that saves of one run in turn (each needs the ETag the
  // one before it got) and reading it again waits for them.
  const saves = useRef(new Map<string, { edits: Edits; run: Promise<void> }>());

  const save = useCallback<Save>((id, annotation, edits) => {
    const before = saves.current.get(id);
    if (before?.edits === edits) return before.run; // being saved already
    const run = (async () => {
      // An edit typed over an outdated annotation is outdated too; any other failure is not its own.
      await before?.run.catch((e: unknown) => {
        if (isConflict(messageOf(e))) throw e;
      });
      const updated = await persist(id, annotation, edits);
      setLoaded((now) => (now?.id === id ? { id, annotation: updated } : now));
    })().finally(() => {
      if (saves.current.get(id)?.edits === edits) saves.current.delete(id);
      // Saved, or outdated: either way what is shown must be read again.
      useUiStore.getState().bumpData();
    });
    saves.current.set(id, { edits, run });
    return run;
  }, []);

  const forget = useCallback(
    (id: string) =>
      setUnsaved((all) => (all.some((u) => u.id === id) ? all.filter((u) => u.id !== id) : all)),
    [],
  );
  const keep = useCallback(
    (edit: UnsavedEdit) => setUnsaved((all) => [...all.filter((u) => u.id !== edit.id), edit]),
    [],
  );

  // Read the selected annotation, and again when any data changed. The one shown stays until the
  // new one is there, so its editor and the edits in it stay too.
  // biome-ignore lint/correctness/useExhaustiveDependencies: selection and dataVersion are triggers.
  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    (async () => {
      await saves.current.get(selectedId)?.run.catch(() => undefined);
      return annotationsProvider.getOne(selectedId);
    })()
      .then((annotation) => {
        if (cancelled) return;
        setLoaded({ id: selectedId, annotation });
        setError(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const message = messageOf(e);
        setError(isGone(message) ? 'this annotation no longer exists' : message);
        if (isGone(message)) setLoaded(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selection, selectedId, dataVersion]);

  const shown = loaded?.id === selectedId ? loaded : null;

  return (
    <aside
      aria-label="Inspector"
      className={cn(
        'rounded-lg border p-4 flex flex-col gap-4',
        !shown && 'text-xs text-muted-foreground',
      )}
    >
      <UnsavedEdits edits={unsaved.filter((u) => u.id !== selectedId)} onDiscard={forget} />
      {shown ? (
        <AnnotationEditor
          key={shown.id}
          id={shown.id}
          annotation={shown.annotation}
          left={unsaved.find((u) => u.id === shown.id)}
          save={save}
          keep={keep}
          forget={forget}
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
            Your edit to “{u.label}” was not saved: {u.message}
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
  id: string;
  annotation: Annotation;
  /** Edits of this annotation that could not be saved when it was left: the form starts from them. */
  left: UnsavedEdit | undefined;
  save: Save;
  keep: (edit: UnsavedEdit) => void;
  forget: (id: string) => void;
}

function AnnotationEditor({ id, annotation, left, save, keep, forget }: AnnotationEditorProps) {
  const [edits, setEdits] = useState<Edits>(left?.edits ?? NO_EDITS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(left?.message ?? null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  /** The edits the server refused last: only the person sends the same ones again. */
  const refused = useRef<Edits | null>(left?.edits ?? null);

  const bodyCollection = bodyCollectionFor(annotation.body_schema_uri);
  const values = valuesOf(annotation, edits);
  const dirty = isDirty(annotation, edits);

  // The kept edits are in this form now.
  useEffect(() => forget(id), [forget, id]);

  const saveNow = useCallback(async () => {
    setSaving(true);
    try {
      await save(id, annotation, edits);
      setEdits((now) => without(now, edits));
      setError(null);
      setSavedAt(Date.now());
    } catch (e) {
      refused.current = edits;
      setError(messageOf(e));
    } finally {
      setSaving(false);
    }
  }, [save, id, annotation, edits]);

  // Auto-save: debounce edits by AUTOSAVE_DELAY_MS, then commit through the
  // same registry path as the manual Save button. Not over someone else's
  // change, and not what was refused already: that takes the Save button.
  useEffect(() => {
    if (!dirty || saving || edits === refused.current || isConflict(error)) return;
    const timer = setTimeout(() => void saveNow(), AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [dirty, saving, edits, error, saveNow]);

  // Leaving the annotation takes this editor away: save what is still pending, or keep it aside
  // when it needs the person.
  const leave = useRef<() => void>(() => undefined);
  useEffect(() => {
    leave.current = () => {
      if (!dirty) return;
      const label = String(values.body.text ?? id);
      if (error && (edits === refused.current || isConflict(error))) {
        keep({ id, label, edits, message: error });
        return;
      }
      save(id, annotation, edits).catch((e: unknown) => {
        const message = messageOf(e);
        // Deleted meanwhile: there is nothing left to save it on.
        if (!isGone(message)) keep({ id, label, edits, message });
      });
    };
  });
  useEffect(() => () => leave.current(), []);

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
          values={values.envelope}
          onChange={(field, value) =>
            setEdits((e) => ({ ...e, envelope: { ...e.envelope, [field]: value } }))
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
            values={values.body}
            onChange={(field, value) =>
              setEdits((e) => ({ ...e, body: { ...e.body, [field]: value } }))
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
            setEdits(NO_EDITS);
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
