import { describe, expect, it } from 'vitest';
import { RemoteAutomationSchema, type RemoteAutomation } from '../agent-handover';
import { automationAllowing, HostAutomationSchema, type HandoverWay, type HostAutomation } from '../remote-host-automation';

const WEB = { projectId: 'web', revision: 3 }, API = { projectId: 'api', revision: 1 }, OLD = { projectId: 'web', revision: 2 };
const always = (projects: object[], ways: { cloud?: boolean; computers?: boolean } = {}) => ({ agents: 'always', cloud: false, computers: false, ...ways, projects }) as RemoteAutomation;
const shown = (setting: RemoteAutomation | null, change: Partial<HostAutomation> = {}) => HostAutomationSchema.parse({ setting, kind: 'projects', projects: [{ ...WEB, name: 'web' }, { ...API, name: 'api' }], administrator: null, fromServer: true, fromComputers: true, ...change });
/** What agents may start without a question: each project by each way. */
const opens = (setting: RemoteAutomation | null) => setting?.agents === 'always' ? setting.projects.flatMap(({ projectId, revision }) => ['app', ...(setting.cloud ? ['server'] : []), ...(setting.computers ? ['carried'] : [])].map(way => `${projectId}@${revision} ${way}`)) : [];

describe('"Always allow in web" on a card', () => {
  it('begins a list, adds to one, and names the project as it is now', () => {
    expect(automationAllowing(shown(null), 'web', 'app')).toEqual(always([WEB]));
    expect(automationAllowing(shown({ agents: 'ask' }), 'web', 'server')).toEqual(always([WEB], { cloud: true }));
    expect(automationAllowing(shown(always([API])), 'web', 'app')).toEqual(always([API, WEB]));
    expect(automationAllowing(shown(always([OLD])), 'web', 'app')).toEqual(always([WEB]));
    expect(automationAllowing(shown(always([WEB])), 'web', 'server')).toEqual(always([WEB], { cloud: true }));
  });

  it('is not offered where the choice is not theirs, or would not count', () => {
    for (const change of [{ administrator: 'disabled' as const }, { projects: [] }]) expect(automationAllowing(shown(null, change), 'web', 'app')).toBeNull();
    expect(automationAllowing(shown({ agents: 'disabled' }), 'web', 'app')).toBeNull();
    expect(automationAllowing(shown(null, { fromServer: false }), 'web', 'server')).toBeNull();
    expect(automationAllowing(shown(null, { fromComputers: false }), 'web', 'carried')).toBeNull();
  });

  it('never opens more than its project by its way and by the person\'s own app, and takes nothing away', () => {
    const lists = [[], [WEB], [API], [OLD], [API, WEB], [API, OLD]], ways: HandoverWay[] = ['app', 'server', 'carried']; let offered = 0;
    for (const list of lists) for (const cloud of [false, true]) for (const computers of [false, true]) for (const way of ways) {
      const before = list.length ? always(list, { cloud, computers }) : null, after = automationAllowing(shown(before), 'web', way);
      if (!after) continue;
      offered += 1;
      const had = opens(before).filter(row => !row.startsWith('web@2')), has = opens(RemoteAutomationSchema.parse(after));
      expect(has).toEqual(expect.arrayContaining([...had, `web@3 ${way}`]));
      expect(has.filter(row => !had.includes(row) && row !== `web@3 ${way}` && row !== 'web@3 app'), JSON.stringify([before, way])).toEqual([]);
    }
    expect(offered).toBeGreaterThan(20);
  });
});
