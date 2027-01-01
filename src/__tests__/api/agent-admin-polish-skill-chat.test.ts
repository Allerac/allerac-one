/** @jest-environment node */
import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { SkillsService } from '@/app/services/skills/skills.service';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { generateResponse } from '@/app/api/skill-eval/generate-response';
import { resetOperationLimitsForTests } from '@/app/lib/operation-limiter';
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

function request(origin = 'http://localhost'): Request {
  return new Request('http://localhost/api/domains/skill-chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
}

describe('improvement chat provider keys', () => {
  const savedEnv = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => {
    jest.clearAllMocks();
    resetOperationLimitsForTests();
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
  it('rejects a cross-origin request before loading or using provider keys', async () => {
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    const res = await skillChat(request('https://other.example'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Cross-origin request rejected' });
    expect(userSettings).not.toHaveBeenCalled();
    expect(systemSettings).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('allows a same-origin request to use the Unit key', async () => {
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    const res = await skillChat(request('http://localhost'));
    expect(res.status).toBe(200);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('limits requests per admin before loading or using provider keys', async () => {
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    for (let i = 0; i < 20; i++) {
      expect((await skillChat(request())).status).toBe(200);
    }
    jest.clearAllMocks();

    const res = await skillChat(request());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(userSettings).not.toHaveBeenCalled();
    expect(systemSettings).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();

    jest.mocked(requireCurrentAdmin).mockResolvedValue({ id: 'other-admin', email: 'b@example.com', is_admin: true } as never);
    expect((await skillChat(request())).status).toBe(200);
  });

  it('releases the concurrency slot when the provider fails', async () => {
    systemSettings.mockResolvedValue({ anthropic_api_key: 'unit-anthropic-key' });
    generate.mockRejectedValue(new Error('provider failed'));
    for (let i = 0; i < 3; i++) {
      expect((await skillChat(request())).status).toBe(500);
    }
    generate.mockResolvedValue(JSON.stringify({ reply: 'ok', changes: [] }));
    expect((await skillChat(request())).status).toBe(200);
  });

});

