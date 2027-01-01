/** @jest-environment node */
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { SkillsService } from '@/app/services/skills/skills.service';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { generateResponse } from '@/app/api/skill-eval/generate-response';
import { POST as skillChat } from '@/app/api/domains/skill-chat/route';

jest.mock('@/app/lib/auth-session', () => ({
  authenticationErrorResponse: () => null,
  requireCurrentAdmin: jest.fn(),
}));
jest.mock('@/app/services/skills/skills.service', () => ({
  SkillsService: jest.fn().mockImplementation(() => ({ getSkillForUser: jest.fn() })),
}));
jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn().mockImplementation(() => ({ loadUserSettings: jest.fn() })),
}));
jest.mock('@/app/services/system/system-settings.service', () => ({
  SystemSettingsService: jest.fn().mockImplementation(() => ({ loadAll: jest.fn() })),
}));
jest.mock('@/app/api/skill-eval/generate-response', () => ({ generateResponse: jest.fn() }));
jest.mock('@/app/services/skills/skill-chat-history.service', () => ({
  skillChatHistoryService: { logUserMessage: jest.fn(), logAssistantReply: jest.fn() },
}));

const userSettings = jest.mocked((UserSettingsService as unknown as jest.Mock).mock.results[0].value.loadUserSettings);
const systemSettings = jest.mocked((SystemSettingsService as unknown as jest.Mock).mock.results[0].value.loadAll);
const getSkill = jest.mocked((SkillsService as unknown as jest.Mock).mock.results[0].value.getSkillForUser);
const generate = jest.mocked(generateResponse);

const body = {
  skillId: '11111111-1111-1111-1111-111111111111',
  domainSlug: 'career',
  model: 'claude-x',
  provider: 'anthropic',
  history: [],
  message: 'make answers shorter',
};

function request(): Request {
  return new Request('http://localhost/api/domains/skill-chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('improvement chat provider keys', () => {
  const savedEnv = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.ANTHROPIC_API_KEY;
    jest.mocked(requireCurrentAdmin).mockResolvedValue({ id: 'admin', email: 'a@example.com', is_admin: true } as never);
    getSkill.mockResolvedValue({ id: body.skillId, name: 'career', display_name: 'Career', content: 'Be brief.' } as never);
    generate.mockResolvedValue(JSON.stringify({ reply: 'ok', changes: [] }));
    userSettings.mockResolvedValue({});
    systemSettings.mockResolvedValue({});
  });
  afterAll(() => {
    if (savedEnv === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedEnv;
  });

  it('uses the Unit key when the admin has no personal key', async () => {
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    const res = await skillChat(request());
    expect(res.status).toBe(200);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][5]).toBe('unit-anthropic-key');
    expect(JSON.stringify(await res.json())).not.toContain('unit-anthropic-key');
  });

  it('prefers the personal key, like the Test tab and public chat', async () => {
    userSettings.mockResolvedValue({ anthropic_api_key: 'personal-key' });
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    const res = await skillChat(request());
    expect(res.status).toBe(200);
    expect(generate.mock.calls[0][5]).toBe('personal-key');
  });

  it('still reports a missing key when neither the admin nor the Unit has one', async () => {
    const res = await skillChat(request());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Anthropic API key not configured' });
    expect(generate).not.toHaveBeenCalled();
  });
});

