// Bind every command's `keybinding` to a global keydown listener. Mod = Meta
// on macOS, Ctrl elsewhere. Only fires when no input/contenteditable has focus.

import { registry } from '@/commands';
import { paramsFromSelection, runOnSelection } from '@/commands/selectionParams';
import { useUiStore } from '@/stores/ui';
import type { CommandDefinition } from 'command-wrapex';
import { useEffect } from 'react';

type Keybinding = NonNullable<CommandDefinition['keybinding']>;

const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);

/** Whether `event` is the keybinding `k`, with exactly its modifiers. */
export function eventMatches(event: KeyboardEvent, k: Keybinding, mac: boolean = isMac): boolean {
  if (event.key.toLowerCase() !== k.key.toLowerCase()) return false;
  // `meta: true` means Mod (Cmd on Mac, Ctrl elsewhere).
  const mod = k.meta ?? false;
  const ctrl = k.ctrl ?? false;
  return (
    event.metaKey === (mac && mod) &&
    event.ctrlKey === (ctrl || (!mac && mod)) &&
    event.shiftKey === (k.shift ?? false) &&
    event.altKey === (k.alt ?? false)
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function useKeyboardShortcuts(): void {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (isTypingTarget(event.target)) return;
      // Taken already (Space picks up a timeline item), or meant for the palette in front.
      if (event.defaultPrevented || useUiStore.getState().paletteOpen) return;
      for (const cmd of registry.list()) {
        if (cmd.keybinding && eventMatches(event, cmd.keybinding)) {
          if (!registry.isAvailable(cmd.id)) continue;
          const from = paramsFromSelection(cmd);
          if (!from.runnable) {
            if (from.say) useUiStore.getState().setNotice(`${cmd.label}: ${from.why}`);
            continue;
          }
          event.preventDefault();
          // An edit of the selection, and Escape (the press that closed the palette), once per press.
          if (event.repeat && (from.params || event.key === 'Escape')) return;
          void runOnSelection(cmd, 'shortcut');
          return;
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
