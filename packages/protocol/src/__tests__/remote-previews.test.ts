import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REMOTE_OPERATIONS, remoteHostOperationPermission, remoteOperationDestination } from '../remote-host';
import { REMOTE_BASE_OPERATIONS } from '../remote-operation-catalog';
import { PREVIEW_LIMITS, PREVIEW_SERVER_READS, PreviewAppFrameSchema, PreviewHostFrameSchema } from '../remote-previews';
import { isWorkspaceRead } from '../workspace-operations';

const workspaceId = randomUUID();
/** Whether a side can read every one of these. */
const reads = (schema: typeof PreviewAppFrameSchema | typeof PreviewHostFrameSchema) => (...parts: unknown[]) => {
  const frame = schema.safeParse({ type: 'preview', parts });
  return frame.success && frame.data.parts.length === parts.length && frame.data.parts.every(part => part.kind !== 'unreadable');
};
const app = reads(PreviewAppFrameSchema), host = reads(PreviewHostFrameSchema);
const open = { kind: 'open', id: 1, workspaceId, port: 5173 };

describe('pages of another computer', () => {
  it('asks for a workspace, a port and a loopback, and can say nothing else about where to go', () => {
    expect([app(open), app({ ...open, family: 4 }), app({ ...open, family: 6 })]).toEqual([true, true, true]);
    for (const more of [{ host: '10.0.0.1' }, { address: '169.254.169.254' }, { url: 'http://localhost:5173/?code=1' }, { path: '/' }, { family: 5 }, { family: '::1' }])
      expect(app({ ...open, ...more }), JSON.stringify(more)).toBe(false);
    for (const port of [0, -1, 65_536, 80.5, '5173', null]) expect(app({ ...open, port }), String(port)).toBe(false);
    expect(app({ ...open, workspaceId: 'web' })).toBe(false);
    expect([app({ ...open, id: 0 }), app({ ...open, id: 1.5 })]).toEqual([false, false]);
  });

  it('carries several connections in one frame, and no more than one frame takes', () => {
    expect(app(open, { kind: 'data', id: 1, bytes: 'R0VU' }, { kind: 'end', id: 1 }, { ...open, id: 2 }, { kind: 'took', id: 2, bytes: 1 }, { kind: 'cut', id: 2 })).toBe(true);
    expect([app(), app(...Array.from({ length: PREVIEW_LIMITS.parts + 1 }, () => ({ kind: 'end', id: 1 })))]).toEqual([false, false]);
  });

  it('carries bytes and nothing that only looks like them', () => {
    const data = (bytes: unknown, more = {}) => ({ kind: 'data', id: 1, bytes, ...more });
    for (const side of [app, host]) {
      expect([side(data('AA==')), side(data('R0VU', { packed: true }))]).toEqual([true, true]);
      for (const bytes of ['', 'R0V', 'not base64!', 7]) expect(side(data(bytes)), String(bytes)).toBe(false);
      expect(side(data('A'.repeat(PREVIEW_LIMITS.frame + 3)))).toBe(false);
      expect(side(data('R0VU', { packed: false }))).toBe(false);
      expect(side({ kind: 'took', id: 1, bytes: PREVIEW_LIMITS.window + 1 })).toBe(false);
    }
  });

  it('says why, takes a reason that a later computer adds, and no sentence in its place', () => {
    for (const kind of ['refused', 'cut']) {
      expect([host({ kind, id: 1, reason: 'closed' }), host({ kind, id: 1, reason: 'paused', resetIn: 60_000 }), host({ kind, id: 1, reason: 'a-later-word' })]).toEqual([true, true, true]);
      expect([host({ kind, id: 1 }), host({ kind, id: 1, reason: 'connect ECONNREFUSED 127.0.0.1:5173' }), host({ kind, id: 1, reason: 'paused', resetIn: 86_400_001 })]).toEqual([false, false, false]);
    }
    // Each side says only its own words.
    expect([app({ kind: 'opened', id: 1 }), app({ kind: 'refused', id: 1, reason: 'closed' }), host(open)]).toEqual([false, false, false]);
  });

  it('takes a part it can\'t read for the end of that connection, and of nothing else', () => {
    const more = [open, { kind: 'pause', id: 2 }, { ...open, id: 3, host: '10.0.0.1' }, { kind: 'data', id: 4, bytes: '?' }, { kind: 'resume' }, { kind: 'cut', id: 'x' }, null, { kind: 'end', id: 1 }];
    expect(PreviewAppFrameSchema.parse({ type: 'preview', parts: more }).parts).toEqual([
      open, { kind: 'unreadable', id: 2 }, { kind: 'unreadable', id: 3 }, { kind: 'unreadable', id: 4 }, { kind: 'end', id: 1 },
    ]);
    expect(PreviewHostFrameSchema.parse({ type: 'preview', parts: [{ kind: 'moved', id: 7, to: 3000 }] }).parts).toEqual([{ kind: 'unreadable', id: 7 }]);
  });

  it('is an operation of the computer itself, which one from before never lists', () => {
    expect([remoteOperationDestination('previews.open'), remoteHostOperationPermission('previews.open')]).toEqual(['host', 'own-automation']);
    expect(REMOTE_BASE_OPERATIONS).not.toContain('previews.open');
  });

  it('names servers by port, with words that are safe to show and no path of that computer', () => {
    const { params, result } = PREVIEW_SERVER_READS['previews.servers'], reads = (...servers: unknown[]) => result.safeParse({ servers }).success;
    expect([params.safeParse({}).success, params.safeParse({ root: '/' }).success, isWorkspaceRead('previews.servers'), REMOTE_OPERATIONS['previews.servers']]).toEqual([true, false, true, 'read']);
    expect(reads({ port: 5173 }, { port: 6006, title: 'Storybook', folder: 'packages/ui', program: 'node' })).toBe(true);
    // Words that aren't are left out, and a server that can't be read is, but never the others with it.
    const shop = { port: 3000, title: 'Shop' };
    for (const broken of [{ port: 5173, title: '' }, { port: 5173, title: 'a\u202eb' }, { port: 5173, title: 'a\u00adb' }, { port: 5173, folder: '/home/ada/shop' }, { port: 5173, folder: '../other' }, { port: 5173, program: 'x'.repeat(65) }])
      expect(result.parse({ servers: [broken, shop] }), JSON.stringify(broken)).toEqual({ servers: [{ port: 5173 }, shop] });
    for (const broken of [{ port: 0 }, null, 'vite', { title: 'No port' }, { port: 3000, title: 'Again' }])
      expect(result.parse({ servers: [shop, broken] }), JSON.stringify(broken)).toEqual({ servers: [shop] });
    expect(reads(...Array.from({ length: 33 }, (_, at) => ({ port: at + 1 })))).toBe(false);
    // A later computer may say more of a server.
    expect(result.parse({ servers: [{ port: 5173, secure: true }] })).toEqual({ servers: [{ port: 5173 }] });
  });
});
