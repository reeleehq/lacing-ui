// Commands for tier CRUD. Tiers are pure metadata; annotations carry their
// tier name as a field, so renaming a tier is a server-side cascade (Phase 4).

import { tierSchema } from '@/domain/collections';
import { undoable } from '@/lib/undo';
import { tiersProvider } from '@/store/factories';
import { defineCommand } from 'command-wrapex';
import { z } from 'zod';
import { WRITES } from './registry';

export const createTierCmd = defineCommand({
  id: 'lacing.tiers.create',
  label: 'Create tier',
  category: 'Tiers',
  tags: [WRITES],
  description: 'Add a new annotation tier (with optional ELAN stereotype).',
  schema: tierSchema,
  execute: async (params) => {
    const created = await tiersProvider.create(params);
    return { success: true, message: `Created tier ${created.name}`, data: created };
  },
});

export const renameTierCmd = defineCommand({
  id: 'lacing.tiers.rename',
  label: 'Rename tier',
  category: 'Tiers',
  tags: [WRITES],
  description: 'Rename a tier. Renames cascade to all annotations on this tier.',
  schema: z.object({ name: z.string(), newName: z.string() }),
  when: 'selection.kind === "tier"',
  requiresConfirmation: true,
  execute: async ({ name, newName }) => {
    // Lacing has no in-place rename — we delete and re-create at server level.
    // Real cascade would happen server-side once the rename endpoint lands.
    const tier = await tiersProvider.update(name, { name: newName });
    return { success: true, data: tier };
  },
});

export const deleteTierCmd = defineCommand({
  id: 'lacing.tiers.delete',
  label: 'Delete tier',
  category: 'Tiers',
  tags: [WRITES],
  description:
    'Remove a tier nothing uses. The server refuses one that still holds annotations or child tiers.',
  schema: z.object({ name: z.string() }),
  when: 'selection.kind === "tier"',
  execute: async ({ name }) => {
    // One Undo re-creates the tier as it was. The server refuses a tier still in use (409),
    // and then this answers its refusal and offers no Undo.
    const tier = await tiersProvider.getOne(name);
    const out = await undoable<{ tier?: typeof tier }>({
      context: 'delete-work',
      start: () => ({}),
      run: async (done) => {
        await tiersProvider.delete(name);
        done.tier = tier;
      },
      isEmpty: (done) => !done.tier,
      undo: async (done) => {
        if (done.tier) await tiersProvider.create(done.tier);
      },
      message: () => `Tier ${name} deleted`,
    });
    return { success: out.ok, message: out.ok ? `Deleted tier ${name}` : out.error };
  },
});

export const listTiersCmd = defineCommand({
  id: 'lacing.tiers.list',
  label: 'List tiers',
  category: 'Tiers',
  description: 'Reload the tier list from the active backend.',
  execute: async () => {
    const result = await tiersProvider.getList({});
    return { success: true, data: result };
  },
});

export const tierCommands = [createTierCmd, renameTierCmd, deleteTierCmd, listTiersCmd];
