/** @jest-environment node */

import { requireCurrentAdmin } from '@/app/lib/auth-session';
import { SkillsService } from '@/app/services/skills/skills.service';
import { generateResponse } from '@/app/api/skill-eval/generate-response';
import { POST as skillChat } from '@/app/api/domains/skill-chat/route';

jest.mock('@/app/lib/auth-session', () => {
  class UnauthorizedError extends Error {}
  class ForbiddenError extends Error {}
  return {
    UnauthorizedError,
    ForbiddenError,
    authenticationErrorResponse: () => null,
    requireCurrentAdmin: jest.fn(),
  };
});

jest.mock('@/app/services/skills/skills.service', () => ({
  SkillsService: jest.fn().mockImplementation(() => ({
    getSkillForUser: jest.fn(),
  })),
}));

jest.mock('@/app/services/user/user-settings.service', () => ({
  UserSettingsService: jest.fn().mockImplementation(() => ({
    loadUserSettings: jest.fn().mockResolvedValue({}),
  })),
}));

jest.mock('@/app/services/system/system-settings.service', () => ({
  SystemSettingsService: jest.fn().mockImplementation(() => ({ loadAll: jest.fn().mockResolvedValue({}) })),
}));

jest.mock('@/app/api/skill-eval/generate-response', () => ({
  generateResponse: jest.fn(),
}));

jest.mock('@/app/services/skills/skill-chat-history.service', () => ({
  skillChatHistoryService: { append: jest.fn(), save: jest.fn(), addMessage: jest.fn() },
}));

const mockGetSkillForUser = jest.mocked(
  (SkillsService as unknown as jest.Mock).mock.results[0].value.getSkillForUser,
);
const mockGenerateResponse = jest.mocked(generateResponse);

const validBody = {
  skillId: '11111111-1111-1111-1111-111111111111',
  domainSlug: 'chat',
  model: 'qwen2.5:3b',
  provider: 'ollama',
  history: [],
  message: 'make the tone friendlier',
};

function request(): Request {
  return new Request('http://localhost/api/domains/skill-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
    body: JSON.stringify(validBody),
  });
}

describe('skill chat model errors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(requireCurrentAdmin).mockResolvedValue({
      id: 'admin-id', email: 'admin@example.com', name: 'Admin', is_admin: true, created_at: new Date(),
    } as never);
    mockGetSkillForUser.mockResolvedValue({
      id: validBody.skillId, name: 'chat-skill', display_name: 'Chat Skill', content: 'Be helpful.',
    } as never);
  });

  it('adds code model_unavailable when the provider cannot be reached, keeping the legacy error text and status', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11555'), { code: 'ECONNREFUSED' });
    mockGenerateResponse.mockRejectedValueOnce(new TypeError('fetch failed', { cause: refused }));
    const res = await skillChat(request());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'LLM error: fetch failed', code: 'model_unavailable' });
  });

  it('does not add the code for other model errors', async () => {
    mockGenerateResponse.mockRejectedValueOnce(new Error('model not found'));
    const res = await skillChat(request());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'LLM error: model not found' });
  });
});
