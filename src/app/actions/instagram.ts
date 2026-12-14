'use server';

import { InstagramCredentialsService } from '@/app/services/instagram/instagram-credentials.service';
import { InstagramGraphService } from '@/app/services/instagram/instagram-graph.service';
import { getImageUploadService } from '@/app/services/image-upload';
import { LLMService } from '@/app/services/llm/llm.service';
import { providerBaseUrl } from '@/app/services/llm/provider-credentials';
import { UserSettingsService } from '@/app/services/user/user-settings.service';
import { SystemSettingsService } from '@/app/services/system/system-settings.service';
import { InstagramTool } from '@/app/tools/instagram.tool';
import { requireCurrentUser } from '@/app/lib/auth-session';
import pool from '@/app/clients/db';
import sharp from 'sharp';

const credService = new InstagramCredentialsService();
const igTool = new InstagramTool();
const userSettingsService = new UserSettingsService();
const systemSettingsService = new SystemSettingsService();

const LOCALE_NAMES: Record<string, string> = { pt: 'Portuguese', es: 'Spanish', en: 'English', fr: 'French', de: 'German', it: 'Italian', ca: 'Catalan' };

function inferImageMediaType(base64Data: string): string {
  const normalized = base64Data.replace(/\s/g, '');
  if (normalized.startsWith('iVBORw0KGgo')) return 'image/png';
  if (normalized.startsWith('/9j/')) return 'image/jpeg';
  if (normalized.startsWith('R0lGOD')) return 'image/gif';

  try {
    const header = Buffer.from(normalized.slice(0, 32), 'base64');
    if (header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP') {
      return 'image/webp';
    }
  } catch {
    return 'image/jpeg';
  }

  return 'image/jpeg';
}

type LLMProviderType = 'github' | 'gemini' | 'anthropic' | 'openai' | 'ollama';

async function getSessionUserId(): Promise<string> {
  const user = await requireCurrentUser();
  return user.id;
}

async function resolveLLMConfig(userId: string, provider: LLMProviderType): Promise<{ token: string; baseUrl: string }> {
  const [settings, sysSettings] = await Promise.all([
    userSettingsService.loadUserSettings(userId),
    systemSettingsService.loadAll(),
  ]);
  switch (provider) {
    case 'gemini':
      return {
        token: settings?.google_api_key || sysSettings.google_api_key || '',
        baseUrl: providerBaseUrl('gemini'),
      };
    case 'anthropic':
      return {
        token: settings?.anthropic_api_key || sysSettings.anthropic_api_key || '',
        baseUrl: providerBaseUrl('anthropic'),
      };
    case 'openai':
      return {
        token: settings?.openai_api_key || sysSettings.openai_api_key || process.env.OPENAI_API_KEY || '',
        baseUrl: providerBaseUrl('openai'),
      };
    case 'ollama':
      return { token: '', baseUrl: '/api/ollama' };
    default:
      return {
        token: settings?.github_token || sysSettings.github_token || process.env.GITHUB_TOKEN || '',
        baseUrl: providerBaseUrl('github'),
      };
  }
}

const DEFAULT_SOCIAL_INSTRUCTIONS = `You create Instagram captions for Allerac — a privacy-first AI assistant platform that runs on the user's own infrastructure, with local LLM support via Ollama.

Brand voice: authentic, technical but accessible, founder-building-in-public energy. Never sound like a press release or a corporate comms team.

Caption structure:
1. Strong hook line that stops the scroll (bold opinion, surprising fact, or personal story)
2. 2–4 lines of substance
3. Question or CTA
4. Blank line
5. Hashtags: 5 niche + 5 medium + 5 broad

Good content angles: privacy narrative ("your AI that never phones home"), local AI, retro terminal UI ("1992 UI, 2025 intelligence"), domain personality (Code = green terminal, Health = teal, Finance = amber), building in public, shipping features.

Never write: "In today's digital landscape", "It's more important than ever", "In conclusion", or any hollow corporate filler.`;

async function buildSocialSystemPrompt(userId: string, locale: string): Promise<string> {
  const language = LOCALE_NAMES[locale] ?? 'English';
  const res = await pool.query(
    `SELECT content FROM user_domain_instructions WHERE user_id = $1 AND domain_slug = 'social'`,
    [userId]
  );
  const userInstructions = res.rows[0]?.content?.trim() || DEFAULT_SOCIAL_INSTRUCTIONS;
  return `You are a social media expert. Always respond in ${language}.\n\n${userInstructions}`;
}

export async function getInstagramStatus() {
  const userId = await getSessionUserId();
  return credService.getStatus(userId);
}

export async function getInstagramRefSettings(): Promise<{ managed: boolean; prefix: string; counter: number }> {
  const userId = await getSessionUserId();
  const result = await pool.query(
    `SELECT ref_managed, ref_prefix, ref_counter FROM instagram_credentials WHERE user_id = $1`,
    [userId]
  );
  return {
    managed: result.rows[0]?.ref_managed ?? false,
    prefix:  result.rows[0]?.ref_prefix  ?? 'REF',
    counter: result.rows[0]?.ref_counter ?? 0,
  };
}

export async function saveInstagramRefSettings(
  managed: boolean, prefix: string, counter: number
): Promise<{ success: boolean; message: string }> {
  const userId = await getSessionUserId();
  try {
    const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9-_]/g, '') || 'REF';
    await pool.query(
      `UPDATE instagram_credentials
       SET ref_managed = $2, ref_prefix = $3, ref_counter = $4, updated_at = NOW()
       WHERE user_id = $1`,
      [userId, managed, cleanPrefix, Math.max(0, counter)]
    );
    return { success: true, message: 'Saved' };
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}

export async function incrementRefCounter(): Promise<string | null> {
  const userId = await getSessionUserId();
  try {
    const result = await pool.query(
      `UPDATE instagram_credentials
       SET ref_counter = ref_counter + 1, updated_at = NOW()
       WHERE user_id = $1
       RETURNING ref_prefix, ref_counter`,
      [userId]
    );
    const { ref_prefix, ref_counter } = result.rows[0];
    return `${ref_prefix}-${String(ref_counter).padStart(3, '0')}`;
  } catch {
    return null;
  }
}

export async function disconnectInstagram() {
  const userId = await getSessionUserId();
  await credService.disconnect(userId);
}

/** Debug: show current subscribed fields and token status */
export async function debugTokenPermissions(): Promise<{ success: boolean; data: any }> {
  const userId = await getSessionUserId();
  try {
    const [accessToken, status] = await Promise.all([
      credService.getAccessToken(userId),
      credService.getStatus(userId),
    ]);
    if (!accessToken) return { success: false, data: 'No token found' };
    const igId = status.ig_business_user_id ?? status.ig_user_id;
    // Fetch me + latest media + first comment (requires manage_comments if present)
    const [meRes, mediaRes] = await Promise.all([
      fetch(`https://graph.instagram.com/v21.0/me?fields=id,username&access_token=${accessToken}`),
      fetch(`https://graph.instagram.com/v21.0/${igId}/media?fields=id&limit=1&access_token=${accessToken}`),
    ]);
    const me    = await meRes.json();
    const media = await mediaRes.json();
    const firstMediaId = media?.data?.[0]?.id;
    let commentsTest: any = null;
    if (firstMediaId) {
      const commentsRes = await fetch(
        `https://graph.instagram.com/v21.0/${firstMediaId}/comments?limit=1&access_token=${accessToken}`
      );
      commentsTest = await commentsRes.json();
    }
    console.log('[Instagram] Token debug — me:', JSON.stringify(me), '| comments_test:', JSON.stringify(commentsTest));
    return { success: true, data: { me, comments_test: commentsTest } };
  } catch (err: any) {
    return { success: false, data: err.message };
  }
}

/** Revoke app permissions from Instagram side, forcing fresh re-authorization on next connect */
export async function revokeInstagramAccess(): Promise<{ success: boolean; message: string }> {
  const userId = await getSessionUserId();
  try {
    const accessToken = await credService.getAccessToken(userId);
    if (!accessToken) return { success: false, message: 'No token found' };
    const res = await fetch(
      `https://graph.instagram.com/v21.0/me/permissions?access_token=${accessToken}`,
      { method: 'DELETE' }
    );
    const data = await res.json();
    console.log('[Instagram] revokeAccess:', JSON.stringify(data));
    if (data.success) {
      await credService.disconnect(userId);
      return { success: true, message: 'Revoked. Now reconnect Instagram.' };
    }
    return { success: false, message: JSON.stringify(data) };
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}

/** Re-subscribe the connected account to both messages and comments webhooks */
export async function resubscribeWebhooks(): Promise<{ success: boolean; message: string }> {
  const userId = await getSessionUserId();
  try {
    const status = await credService.getStatus(userId);
    if (!status.is_connected) return { success: false, message: 'No connected Instagram account' };

    const accessToken = await credService.getAccessToken(userId);
    if (!accessToken) return { success: false, message: 'No access token found' };

    const igUserId = status.ig_business_user_id ?? status.ig_user_id;
    if (!igUserId) return { success: false, message: 'No Instagram user ID found' };

    const res = await fetch(
      `https://graph.instagram.com/v21.0/${igUserId}/subscribed_apps`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ subscribed_fields: 'messages,comments' }),
      }
    );
    const data = await res.json();
    console.log('[Instagram] resubscribeWebhooks:', JSON.stringify(data));
    if (data.success) return { success: true, message: `Subscribed to messages + comments` };
    return { success: false, message: JSON.stringify(data) };
  } catch (err: any) {
    return { success: false, message: err.message };
  }
}

/**
 * Generate Instagram caption using LLM
 * @param imageInput - Either a public image URL (http/https) or base64-encoded image data
 * @param modelId - Model ID from user's selection (e.g. 'gemini-2.5-flash', 'gpt-4o-mini')
 * @param provider - Provider from user's selection ('github' | 'gemini' | 'anthropic' | 'openai' | 'ollama')
 */
export async function generateCaption(
  imageInput: string,
  topic?: string,
  locale = 'en',
  modelId = 'gpt-4o-mini',
  provider: LLMProviderType = 'github'
): Promise<{ success: true; caption: string } | { success: false; error: string }> {
  const userId = await getSessionUserId();
  try {
    const language = LOCALE_NAMES[locale] ?? 'English';
    const [llmConfig, systemPrompt] = await Promise.all([
      resolveLLMConfig(userId, provider),
      buildSocialSystemPrompt(userId, locale),
    ]);
    if (provider !== 'ollama' && !llmConfig.token) {
      return { success: false, error: `API key for ${provider} not configured. Please add it in Settings → API Keys.` };
    }
    const llmService = new LLMService(provider, llmConfig.baseUrl, {
      githubToken: provider === 'github' ? llmConfig.token : undefined,
      geminiToken: provider === 'gemini' ? llmConfig.token : undefined,
      anthropicToken: provider === 'anthropic' ? llmConfig.token : undefined,
      openaiToken: provider === 'openai' ? llmConfig.token : undefined,
    });

    const imageMessage = topic
      ? `Generate a creative and engaging Instagram caption for a post about "${topic}". Include relevant context but keep it concise (max 150 chars). Do not include any hashtags. Write in ${language}.`
      : `Generate a creative and engaging Instagram caption for this image. Keep it concise and engaging (max 150 chars). Do not include any hashtags. Write in ${language}.`;

    // Detect if input is a URL, data URI, or base64
    let imageUrl: string;
    if (imageInput.startsWith('http://') || imageInput.startsWith('https://')) {
      // Public URL
      imageUrl = imageInput;
    } else if (imageInput.startsWith('data:')) {
      // Already a data URI
      imageUrl = imageInput;
    } else {
      // Plain base64, add a data URI prefix matching the image signature
      imageUrl = `data:${inferImageMediaType(imageInput)};base64,${imageInput}`;
    }

    const response = await llmService.chatCompletion({
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: imageMessage },
            { type: 'image_url', image_url: { url: imageUrl } },
          ],
        },
      ],
      model: modelId,
      temperature: 0.7,
      max_tokens: 200,
      purpose: 'social',
      userId,
      domain: 'social',
    });

    const caption = response.choices[0]?.message?.content || '';
    if (!caption) {
      return { success: false, error: 'Failed to generate caption' };
    }

    return { success: true, caption };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Generate Instagram hashtags using LLM
 */
export async function generateTags(
  caption?: string,
  locale = 'en',
  modelId = 'gpt-4o-mini',
  provider: LLMProviderType = 'github'
): Promise<{ success: true; tags: string } | { success: false; error: string }> {
  const userId = await getSessionUserId();
  try {
    const language = LOCALE_NAMES[locale] ?? 'English';
    const [llmConfig, systemPrompt] = await Promise.all([
      resolveLLMConfig(userId, provider),
      buildSocialSystemPrompt(userId, locale),
    ]);
    if (provider !== 'ollama' && !llmConfig.token) {
      return { success: false, error: `API key for ${provider} not configured. Please add it in Settings → API Keys.` };
    }
    const llmService = new LLMService(provider, llmConfig.baseUrl, {
      githubToken: provider === 'github' ? llmConfig.token : undefined,
      geminiToken: provider === 'gemini' ? llmConfig.token : undefined,
      anthropicToken: provider === 'anthropic' ? llmConfig.token : undefined,
      openaiToken: provider === 'openai' ? llmConfig.token : undefined,
    });

    const prompt = caption
      ? `Generate 10-15 relevant Instagram hashtags for a post with this caption: "${caption}". The caption is in ${language} — use hashtags in ${language} where applicable (mix with global English hashtags is fine). Return only hashtags separated by spaces, no numbering.`
      : `Generate 10-15 relevant Instagram hashtags for general engagement in ${language}. Return only hashtags separated by spaces, no numbering.`;

    const response = await llmService.chatCompletion({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
      model: modelId,
      temperature: 0.6,
      max_tokens: 150,
      purpose: 'social',
      userId,
      domain: 'social',
    });

    const tags = response.choices[0]?.message?.content || '';
    if (!tags) {
      return { success: false, error: 'Failed to generate tags' };
    }

    return { success: true, tags };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}


/** Convert base64 image, validate it, and upload it to Azure Blob Storage. */
async function prepareImageForInstagram(imageBase64: string): Promise<string> {
  const rawBuffer = Buffer.from(imageBase64, 'base64');
  const image = sharp(rawBuffer);
  const meta = await image.metadata();

  if (!meta.width || !meta.height) {
    throw new Error('Não foi possível ler a imagem. Verifica se o ficheiro está correto.');
  }
  if (meta.width < 320 || meta.height < 320) {
    throw new Error(`A imagem é demasiado pequena (${meta.width}x${meta.height}px). O Instagram requer no mínimo 320x320px.`);
  }

  const buffer = meta.format === 'jpeg' ? rawBuffer : await image.jpeg({ quality: 92 }).toBuffer();
  const uploadService = getImageUploadService();
  const uploaded = await uploadService.upload(buffer, 'instagram-post.jpg', 'instagram');
  return uploaded.publicUrl;
}

/**
 * Publish Instagram post (single image)
 */
export async function publishInstagramPost(
  imageBase64: string,
  caption: string
): Promise<{ success: true; postId: string; message: string } | { success: false; error: string }> {
  const userId = await getSessionUserId();
  try {
    const publicUrl = await prepareImageForInstagram(imageBase64);
    const result = await igTool.publishPost(userId, caption, publicUrl);

    if ('error' in result) {
      return { success: false, error: (result as any).error };
    }

    return {
      success: true,
      postId: (result as any).post_id,
      message: (result as any).message,
    };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

/**
 * Publish Instagram carousel (2–10 images)
 */
export async function publishInstagramCarousel(
  imagesBase64: string[],
  caption: string
): Promise<{ success: true; postId: string; message: string } | { success: false; error: string }> {
  const userId = await getSessionUserId();
  try {
    if (imagesBase64.length < 2 || imagesBase64.length > 10) {
      return { success: false, error: `O carrossel requer entre 2 e 10 imagens (recebido: ${imagesBase64.length}).` };
    }

    const imageUrls = await Promise.all(imagesBase64.map(prepareImageForInstagram));

    const effectiveUserId = await credService.resolveCredentialsUserId(userId);
    const status = await credService.getStatus(effectiveUserId);
    if (!status.is_connected) return { success: false, error: 'Instagram não conectado.' };

    const accessToken = await credService.getAccessToken(effectiveUserId);
    if (!accessToken) return { success: false, error: 'Não foi possível obter o token de acesso.' };

    const businessUserId = status.ig_business_user_id || status.ig_user_id;
    if (!businessUserId) return { success: false, error: 'Nenhum ID de utilizador Instagram disponível.' };

    const igService = new InstagramGraphService();
    const result = await igService.publishCarousel(accessToken, businessUserId, imageUrls, caption);

    return {
      success: true,
      postId: result.id,
      message: `Carrossel publicado com sucesso! Post ID: ${result.id}`,
    };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}
