import { modelFromEvent, modelFromHistory, withModelEvent } from '@/app/lib/chat-model-events';

type Msg = { role: string; content: string; model?: ReturnType<typeof modelFromEvent> & object };

describe('chat model events', () => {
  const modelEvent = {
    type: 'model',
    model: { id: 'qwen2.5:3b', name: 'Qwen 2.5 3B', provider: 'ollama', local: true },
    source: 'user',
    skipped: [{ modelId: 'gpt-5.6-luna', source: 'domain', reason: 'missing_key' }],
  };

  it('reads the model event and the fallback event', () => {
    expect(modelFromEvent(modelEvent)).toEqual({
      id: 'qwen2.5:3b',
      name: 'Qwen 2.5 3B',
      local: true,
      skipped: [{ modelId: 'gpt-5.6-luna', source: 'domain', reason: 'missing_key' }],
    });
    expect(modelFromEvent({ type: 'model_fallback', model: 'claude-haiku-4-5-20251001', name: 'Claude Haiku', local: false, failedModel: 'qwen2.5:3b' }))
      .toEqual({ id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku', local: false, fallback: true, failedModel: 'qwen2.5:3b' });
    expect(modelFromEvent({ type: 'token', content: 'x' })).toBeNull();
    expect(modelFromEvent({ type: 'model', model: {} })).toBeNull();
  });

  it('puts the model on the reply being written, keeping the skipped list through a fallback', () => {
    const messages: Msg[] = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }];
    const withModel = withModelEvent(messages, modelEvent);
    expect(withModel[1].model).toMatchObject({ id: 'qwen2.5:3b' });

    const withFallback = withModelEvent(withModel, { type: 'model_fallback', model: 'gpt-4o', failedModel: 'qwen2.5:3b' });
    expect(withFallback[1].model).toMatchObject({ id: 'gpt-4o', fallback: true, failedModel: 'qwen2.5:3b' });
    expect(withFallback[1].model?.skipped).toHaveLength(1);
  });

  it('leaves the list alone when the last message is not a reply or the event is not about the model', () => {
    const messages: Msg[] = [{ role: 'user', content: 'hi' }];
    expect(withModelEvent(messages, modelEvent)).toBe(messages);
    const replies: Msg[] = [{ role: 'assistant', content: '' }];
    expect(withModelEvent(replies, { type: 'done' })).toBe(replies);
  });

  it('reads the model stored with a reply', () => {
    expect(modelFromHistory({ model_id: 'qwen2.5:3b', model_fallback: false }))
      .toMatchObject({ id: 'qwen2.5:3b', local: true, fallback: false });
    expect(modelFromHistory({ model_id: 'gpt-4o', model_fallback: true })).toMatchObject({ local: false, fallback: true });
    expect(modelFromHistory({ model_id: null })).toBeUndefined();
  });
});
