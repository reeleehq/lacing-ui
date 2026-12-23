// Run a command from a shortcut or the palette, where nothing is typed in: what
// it needs comes from the selection.
//
// A command that acts on the selection says so in its when-clause, and its
// schema says what it needs. When the selected annotation's id (or the
// selected tier's name) is all of it, that is what it gets; a command that
// needs more has to be given it by a form. While several annotations are
// picked, "the selected one" is not what the user sees selected, so only a
// command that takes the picked ones runs.

import { useUiStore } from '@/stores/ui';
import type { CommandDefinition } from 'command-wrapex';
import { TAKES_PICKED, registry } from './registry';

export type SelectionParams =
  | { runnable: true; params: Record<string, unknown> | undefined }
  /** `say`: the user can put it right, so a shortcut says why it did nothing. */
  | { runnable: false; why: string; say?: boolean };

function selectedAs(when: string | undefined): Record<string, unknown> | undefined {
  const { selection } = useUiStore.getState();
  if (when === 'selection.kind === "annotation"' && selection.kind === 'annotation')
    return { id: selection.id };
  if (when === 'selection.kind === "tier"' && selection.kind === 'tier')
    return { name: selection.name };
  return undefined;
}

/** What to run `command` with now, or why the selection is not enough for it. */
export function paramsFromSelection(command: CommandDefinition): SelectionParams {
  if (!command.schema) return { runnable: true, params: undefined };
  const params = selectedAs(command.when);
  if (!params || !command.schema.safeParse(params).success)
    return { runnable: false, why: 'needs params' };
  if (params.id && useUiStore.getState().picked.length && !command.tags?.includes(TAKES_PICKED))
    return { runnable: false, why: 'one annotation at a time', say: true };
  return { runnable: true, params };
}

let latest = 0;

/** Run `command` on the selection; when it fails, the app says why. */
export async function runOnSelection(command: CommandDefinition, source: string): Promise<void> {
  const from = paramsFromSelection(command);
  if (!from.runnable) return;
  const run = ++latest;
  const { setNotice } = useUiStore.getState();
  setNotice(null);
  const result = await registry.execute(command.id, from.params, { source });
  if (!result.success && run === latest)
    setNotice(`${command.label}: ${result.message ?? 'failed'}`);
}
