// Single command registry per app instance.
//
// Default middleware = error boundary + logging + validation. Innermost, so
// that a call the validation refuses costs nothing, one more has the app read
// its data again after a command tagged `WRITES`. Telemetry will be a separate
// middleware once OpenTelemetry is wired (Phase 5).
//
// `evaluateWhen` reads boolean flags out of a tiny app-context object that the
// `contextProvider` rebuilds on every execute() — so when-clauses always see
// fresh state.

import { useUiStore } from '@/stores/ui';
import { createDefaultMiddleware, createRegistry } from 'command-wrapex';
import type {
  CommandContext,
  CommandMiddleware,
  CommandRegistry,
  WhenClauseEvaluator,
} from 'command-wrapex';

interface AppWhenContext {
  selection: 'none' | 'annotation' | 'tier';
  hasAnnotations: boolean;
  picked: number;
}

function buildWhenContext(): AppWhenContext {
  const ui = useUiStore.getState();
  return {
    selection: ui.selection.kind,
    hasAnnotations: ui.lastListSize > 0,
    picked: ui.picked.length,
  };
}

const evaluateWhen: WhenClauseEvaluator = (clause: string) => {
  // Tiny when-clause evaluator: boolean flag names + "selection==='annotation'"
  // style equality. No JS eval — just a switch on known clauses.
  const ctx = buildWhenContext();
  switch (clause) {
    case 'hasAnnotations':
      return ctx.hasAnnotations;
    case 'selection.kind === "annotation"':
      return ctx.selection === 'annotation';
    case 'selection.kind === "tier"':
      return ctx.selection === 'tier';
    case 'selection.kind !== "none"':
      return ctx.selection !== 'none';
    case 'picked.length > 0':
      return ctx.picked > 0;
    default:
      // Unknown clauses default to TRUE so commands aren't accidentally hidden
      // — surface a console warning so we catch typos in dev.
      console.warn(`[wrapex] unknown when-clause: ${clause}`);
      return true;
  }
};

const contextProvider = (): Partial<CommandContext> => ({
  ui: useUiStore.getState(),
});

/** The tag of a command that writes annotations or tiers. */
export const WRITES = 'writes';

/** The tag of a command on the selected annotation that takes the picked ones instead when there are any. */
export const TAKES_PICKED = 'takes-picked';

/** Have everything on screen read again after a write; one that failed may have done a part of it. */
const refreshAfterWrites: CommandMiddleware = async (command, _params, _context, next) => {
  try {
    return await next();
  } finally {
    if (command.tags?.includes(WRITES)) useUiStore.getState().bumpData();
  }
};

export const registry: CommandRegistry = createRegistry({
  middleware: [...createDefaultMiddleware(), refreshAfterWrites],
  evaluateWhen,
  contextProvider,
});
