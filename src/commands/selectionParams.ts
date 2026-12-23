// Parameters a command can take from what is selected, so that a shortcut or
// the palette can run it with nothing typed in.
//
// A command that acts on the selection says so in its when-clause, and its
// schema says what it needs. When the selected annotation's id (or the
// selected tier's name) is all of it, that is what it gets; a command that
// needs more has to be given it by a form.

import { type Selection, useUiStore } from '@/stores/ui';
import type { CommandDefinition } from 'command-wrapex';

export type SelectionParams =
  | { runnable: true; params: Record<string, unknown> | undefined }
  | { runnable: false };

function selectedAs(when: string | undefined, selection: Selection) {
  if (when === 'selection.kind === "annotation"' && selection.kind === 'annotation')
    return { id: selection.id };
  if (when === 'selection.kind === "tier"' && selection.kind === 'tier')
    return { name: selection.name };
  return undefined;
}

/** What to run `command` with, or that it needs more than the selection holds. */
export function paramsFromSelection(
  command: Pick<CommandDefinition, 'schema' | 'when'>,
  selection: Selection = useUiStore.getState().selection,
): SelectionParams {
  if (!command.schema) return { runnable: true, params: undefined };
  const params = selectedAs(command.when, selection);
  return params && command.schema.safeParse(params).success
    ? { runnable: true, params }
    : { runnable: false };
}
