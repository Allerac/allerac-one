jest.mock('@/app/services/skills/skills.service', () => ({
  skillsService: {
    getSkillTools: jest.fn(),
  },
}));

jest.mock('@/app/services/agent/agent-tool-settings.repository', () => ({
  loadAgentToolSettings: jest.fn().mockResolvedValue({ modules: {}, tools: {}, skills: {} }),
}));

import { skillsService } from '@/app/services/skills/skills.service';
import { PUBLIC_DOMAIN_FORBIDDEN_TOOL_NAMES, isToolForbiddenInDomain, resolveChatTools } from '@/app/services/chat/chat-tool-registry';

const mockedGetSkillTools = jest.mocked(skillsService.getSkillTools);

describe('resolveChatTools', () => {
  beforeEach(() => mockedGetSkillTools.mockReset());

  test('always includes notes and only includes domain-specific tools for the active domain', async () => {
    mockedGetSkillTools.mockResolvedValue([]);

    const tools = await resolveChatTools('skill-1', 'email');
    const names = tools.map((tool) => tool.function.name);

    expect(names).toContain('save_note');
    expect(names).toContain('list_emails');
    expect(names).not.toContain('list_jobs');
    expect(names).not.toContain('list_tickets');
  });

  test('filters universal tools using skill assignments', async () => {
    mockedGetSkillTools.mockResolvedValue(['search_web']);

    const tools = await resolveChatTools('skill-1', 'chat');
    const names = tools.map((tool) => tool.function.name);

    expect(names).toContain('search_web');
    expect(names).toContain('save_note');
    expect(names).toContain('recall_memory');
    expect(names).toContain('schedule_task');
    expect(names).toContain('learn_instruction');
    expect(names).not.toContain('execute_shell');
  });

  test('allows every domain to create memories; the chat agent also manages memory (unified memory)', async () => {
    mockedGetSkillTools.mockResolvedValue(['search_web']);

    const memoryNames = (await resolveChatTools('skill-1', 'memory'))
      .map((tool) => tool.function.name);
    const chatNames = (await resolveChatTools('skill-1', 'chat'))
      .map((tool) => tool.function.name);

    expect(memoryNames).toEqual(expect.arrayContaining([
      'recall_memory',
      'search_memory',
      'create_memory',
      'delete_memory',
    ]));
    expect(chatNames).toContain('recall_memory');
    expect(chatNames).toContain('create_memory');
    // The skill lists only search_web, so chat leaves out memory management.
    expect(chatNames).not.toContain('search_memory');
    const codeNames = (await resolveChatTools('skill-1', 'code')).map((tool) => tool.function.name);
    expect(codeNames).not.toContain('search_memory');
    expect(codeNames).not.toContain('delete_memory');
  });

  test('gives alleracweb exactly zero tools even when its skill assignment is missing', async () => {
    mockedGetSkillTools.mockResolvedValue([]);

    const tools = await resolveChatTools('alleracweb-skill', 'alleracweb');

    expect(tools).toEqual([]);
    expect(mockedGetSkillTools).not.toHaveBeenCalled();
  });

  test('gives academy exactly zero tools even when its skill assignment is missing', async () => {
    mockedGetSkillTools.mockResolvedValue([]);

    const tools = await resolveChatTools('academy-skill', 'academy');

    expect(tools).toEqual([]);
    expect(mockedGetSkillTools).not.toHaveBeenCalled();
  });

  test.each([
    ['missing skill', null, []],
    ['no skill tools', 'career-skill', []],
    ['explicit tool assignments', 'career-skill', ['create_ticket', 'create_memory', 'learn_instruction', 'schedule_task', 'save_note', 'execute_shell', 'search_web']],
  ] as [string, string | null, string[]][])('gives career exactly zero tools with %s', async (_label, skillId, assigned) => {
    mockedGetSkillTools.mockResolvedValue(assigned);
    const tools = await resolveChatTools(skillId, 'career', { allowShell: true, allowFederation: true, allowManager: true });
    expect(tools).toEqual([]);
    expect(mockedGetSkillTools).not.toHaveBeenCalled();
  });

  test('career keeps the forbidden-tool backstop', () => {
    expect(PUBLIC_DOMAIN_FORBIDDEN_TOOL_NAMES).toEqual(expect.arrayContaining(['execute_shell', 'edit_file', 'github_create_pr', 'read_logs']));
    for (const tool of PUBLIC_DOMAIN_FORBIDDEN_TOOL_NAMES) {
      expect(isToolForbiddenInDomain(tool, 'career')).toBe(true);
    }
  });

  test('omits executor-backed tools unless shell access is explicitly allowed', async () => {
    mockedGetSkillTools.mockResolvedValue([]);

    const defaultNames = (await resolveChatTools(null, 'code')).map((tool) => tool.function.name);
    expect(defaultNames).not.toContain('execute_shell');
    expect(defaultNames).not.toContain('edit_file');

    const deniedNames = (await resolveChatTools(null, 'code', { allowShell: false }))
      .map((tool) => tool.function.name);
    expect(deniedNames).not.toContain('execute_shell');

    const allowedNames = (await resolveChatTools(null, 'code', { allowShell: true }))
      .map((tool) => tool.function.name);
    expect(allowedNames).toContain('execute_shell');
    expect(allowedNames).toContain('edit_file');
  });

  test('a skill that lists execute_shell does not bypass the shell check', async () => {
    mockedGetSkillTools.mockResolvedValue(['execute_shell', 'search_web']);

    const names = (await resolveChatTools('programmer', 'code')).map((tool) => tool.function.name);
    expect(names).toContain('search_web');
    expect(names).not.toContain('execute_shell');
  });

  test('public website domains never get shell, GitHub or logs tools, even for admins', async () => {
    // Empty skill_tools falls through to the full registry; allowShell=true
    // simulates an admin-owned bot key (the "admin bypass trap").
    mockedGetSkillTools.mockResolvedValue([]);

    const names = (await resolveChatTools('openworld-skill', 'openworld', { allowShell: true }))
      .map((tool) => tool.function.name);

    expect(names).toContain('search_web');
    expect(names).not.toContain('execute_shell');
    expect(names).not.toContain('edit_file');
    expect(names.some((name) => name.startsWith('github_'))).toBe(false);
    expect(names).not.toContain('read_logs');

    const codeNames = (await resolveChatTools('openworld-skill', 'code', { allowShell: true }))
      .map((tool) => tool.function.name);
    expect(codeNames).toContain('execute_shell');
    expect(codeNames).toContain('github_create_pr');
  });
});
