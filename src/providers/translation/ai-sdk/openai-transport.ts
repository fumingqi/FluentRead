/**
 * @file src/providers/translation/ai-sdk/openai-transport.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：组织 OpenAI 兼容翻译请求的共享准备、响应归一和生命周期，向扩展 SDK 与 standalone HTTP 执行器提供同一端口。
 * 主要内容：冻结请求级配置，解析服务 endpoint 与模型，构造 commonMsgTemplate，将固定 payload 交给执行端口；把真实 HTTP 请求和响应读取登记到后台并发租约，避免取消提前释放槽位；在自定义请求体合并后仅为官方 MiMo 端点兜底退役编号；按实际 Chat 端点统一输出 token 上限，清理推理内容、执行预算和归一错误。公开 translateOpenAICompatible 及请求、执行端口类型，不依赖任一具体执行器。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {
  isHunyuanMtModel,
  isLikelyTranslationPromptEcho,
  stripHallucinatedHtmlTags,
  stripTranslationReasoning as contentPostHandler,
} from '@/src/core/translation/prompts';
import {normalizeChatCompletionRequest} from './chatCompletionRequest';
import {commonMsgTemplate} from '@/src/services/translation/templates';
import {services} from '@/src/core/config/catalog';
import {isCustomOpenAIProviderId} from '@/src/core/config/customOpenAI';
import {parseCustomHeaders, mergeCustomHeaders} from '@/src/core/config/customHeaders';
import {
  resolveOpenAICompatibleEndpoint,
  resolveOfficialMimoModel,
  type ResolvedOpenAICompatibleEndpoint,
} from './endpoints';
import {LlmTransportError} from './transport-errors';
import {createImageInputHttpError} from '@/src/platform/http/errors';
import {cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {boundErrorResponse, OPENAI_ERROR_BODY_LIMIT} from './boundedErrorResponse';
import type {TranslationRequestLease} from '@/src/services/translation/requestScheduler';
import {
    requireTranslationProviderConfig,
    getTranslationRequestScheduler,
    reportTranslationModelUsage,
    getTranslationImageInput,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequestContext} from '@/src/services/translation/types';
import type {TranslationProviderConfigSnapshot} from '@/src/services/translation/types';
import {normalizeOpenAICompatibleUsage} from '../usage';
import {normalizeTranslationMaxRetries} from '@/src/core/config/scheduling';
import {DEFAULT_AI_REQUEST_TIMEOUT_MS, normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';

export const AI_SDK_REQUEST_TIMEOUT_MS = DEFAULT_AI_REQUEST_TIMEOUT_MS;
export const AI_SDK_MAX_RETRIES = 2;

export interface AiSdkTranslationRequest extends TranslationProviderRequestContext {
  origin: string | string[];
  pageContext?: string;
  subtitleContext?: string;
  summaryPrompt?: string;
  summarySystemPrompt?: string;
  serviceOverride?: string;
  modelOverride?: string;
  thinkingOverride?: boolean;
  targetLanguage?: string;
  requestTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

interface OpenAICompatiblePayload extends Record<string, unknown> {
  model: string;
  messages: unknown[];
}

const HY_MT_STOP_SEQUENCES = [
  '</source>',
  '</target>',
  '</response>',
  '<|hy_end_of_sentence|>',
  '<｜hy_end_of_sentence｜>',
  '</hy_end_of_sentence>',
  '<|hy-Assistant|>',
  '<｜hy-Assistant｜>',
  '<|hy-User|>',
  '<｜hy-User｜>',
  '<｜hy_',
  '<|hy_',
  '<｜hy-',
  '<|hy-',
  '｜hy_',
  '|hy_',
  '｜hy-',
  '|hy-',
  'hy_end',
  'hy_End',
  'hy_begin',
  'hy_Begin',
  'hy_place',
  '<｠',
  '<》',
  '<｜',
] as const;

const HY_MT_LANGUAGE_NAMES: Readonly<Record<string, {zh?: string; en: string}>> = {
  'zh-hans': {zh: '简体中文', en: 'Simplified Chinese'},
  'zh-cn': {zh: '简体中文', en: 'Simplified Chinese'},
  zh: {zh: '中文', en: 'Chinese'},
  'zh-hant': {zh: '繁体中文', en: 'Traditional Chinese'},
  'zh-tw': {zh: '繁体中文', en: 'Traditional Chinese'},
  'zh-hk': {zh: '繁体中文', en: 'Traditional Chinese'},
  en: {en: 'English'},
  'en-us': {en: 'English'},
  'en-gb': {en: 'English'},
  ja: {en: 'Japanese'},
  ko: {en: 'Korean'},
  fr: {en: 'French'},
  de: {en: 'German'},
  es: {en: 'Spanish'},
  ru: {en: 'Russian'},
  pt: {en: 'Portuguese'},
  it: {en: 'Italian'},
  ar: {en: 'Arabic'},
  vi: {en: 'Vietnamese'},
  th: {en: 'Thai'},
  id: {en: 'Indonesian'},
  nl: {en: 'Dutch'},
  pl: {en: 'Polish'},
  tr: {en: 'Turkish'},
  uk: {en: 'Ukrainian'},
};

function isHyMtShortPhrase(origin: string, preserveSlots: boolean): boolean {
  if (preserveSlots) return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed.length > 32 || /[\r\n]/.test(trimmed)) return false;
  if (/[.?!。？！;:；：]/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/u).filter(Boolean);
  return words.length <= 3;
}

function buildHyMtUserPrompt(
  origin: string,
  targetLanguage: string,
  preserveSlots: boolean,
  fallbackTemplate = false,
): string {
  const normalizedTarget = targetLanguage.trim().toLowerCase();
  const mapped = HY_MT_LANGUAGE_NAMES[normalizedTarget];
  const shortPhrase = isHyMtShortPhrase(origin, preserveSlots);
  if (mapped?.zh && !fallbackTemplate) {
    if (shortPhrase) {
      return `将以下词组翻译为${mapped.zh}，只输出译文：\n${origin}`;
    }
    const slotRule = preserveSlots ? '，并原样保留所有 FluentRead BEGIN/END 标记' : '';
    return `将以下文本翻译为${mapped.zh}，注意只需要输出翻译后的结果，不要额外解释${slotRule}：\n\n${origin}`;
  }
  const targetName = mapped?.en || targetLanguage.trim() || 'English';
  const slotRule = preserveSlots
    ? ' Preserve every FluentRead BEGIN/END marker exactly once and in its original order.'
    : '';
  return `Translate the following segment into ${targetName}, without additional explanation.${slotRule}\n\n${origin}`;
}

function isHyMtShortPhraseHallucination(origin: string, translated: string): boolean {
  const trimmedOrigin = origin.trim();
  if (!trimmedOrigin || trimmedOrigin.length > 32 || /[\r\n]/.test(trimmedOrigin)) return false;
  return translated.length >= Math.max(60, trimmedOrigin.length * 6);
}

/** 将多句长段拆分为独立句子，用于 Hy-MT 对整段直接吐 EOS（eval=1 空响应）时的逐句兜底恢复。 */
function splitHyMtSentences(origin: string): string[] {
  if (/___FLUENTREAD_[a-z0-9_-]+_\d+_(?:BEGIN|END)___/iu.test(origin)) return [];
  const trimmed = origin.trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split(/(?<=[.!?。！？;；]["”’)\]]*)(?:\s+|\n+)/u)
    .map(part => part.trim())
    .filter(Boolean);
  return parts.length >= 2 ? parts : [];
}

/** 单句过长且双模板均返回空串时，在中点附近按从句标点（逗号/破折号/冒号/空格）一分为二。 */
function splitHyMtClauseInHalf(segment: string): [string, string] | null {
  if (/___FLUENTREAD_[a-z0-9_-]+_\d+_(?:BEGIN|END)___/iu.test(segment)) return null;
  const trimmed = segment.trim();
  if (trimmed.length < 40) return null;
  const mid = Math.floor(trimmed.length / 2);
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const match of trimmed.matchAll(/(?:[,，、:：]\s*|\s+[-–—]\s+)/gu)) {
    const splitAt = (match.index ?? 0) + match[0].length;
    if (splitAt < 12 || splitAt > trimmed.length - 12) continue;
    const distance = Math.abs(splitAt - mid);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = splitAt;
    }
  }
  if (bestIndex < 0) {
    for (const match of trimmed.matchAll(/\s+/gu)) {
      const splitAt = (match.index ?? 0) + match[0].length;
      if (splitAt < 12 || splitAt > trimmed.length - 12) continue;
      const distance = Math.abs(splitAt - mid);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = splitAt;
      }
    }
  }
  if (bestIndex < 0) return null;
  const left = trimmed.slice(0, bestIndex).trim();
  const right = trimmed.slice(bestIndex).trim();
  return left && right ? [left, right] : null;
}

interface HyMtSlotBlock {
  readonly prefix: string;
  readonly startMarker: string;
  readonly text: string;
  readonly endMarker: string;
}

/**
 * 解析 FluentRead 槽协议文本（___FLUENTREAD_<nonce>_<idx>_BEGIN___...___END___）。
 * Hy-MT 专用翻译模型无法稳定原样保留长槽标记；在本地拆出每个槽的纯文本分别翻译后再原位回填，
 * 既保护行内链接/加粗等富文本结构，又彻底避免槽标记触发模型幻觉或空响应。
 */
function parseHyMtSlotBlocks(origin: string): { blocks: HyMtSlotBlock[]; suffix: string } | null {
  const pattern = /(___FLUENTREAD_([a-z0-9_-]+)_(\d+)_BEGIN___)([\s\S]*?)(___FLUENTREAD_\2_\3_END___)/giu;
  const blocks: HyMtSlotBlock[] = [];
  let cursor = 0;
  for (const match of origin.matchAll(pattern)) {
    const index = match.index ?? 0;
    blocks.push({
      prefix: origin.slice(cursor, index),
      startMarker: match[1]!,
      text: match[4]!,
      endMarker: match[5]!,
    });
    cursor = index + match[0].length;
  }
  if (blocks.length === 0) return null;
  return { blocks, suffix: origin.slice(cursor) };
}

function joinHyMtSentenceTranslations(parts: readonly string[], targetLanguage: string): string {
  const normalizedTarget = targetLanguage.trim().toLowerCase();
  const cjk = normalizedTarget.startsWith('zh') || normalizedTarget === 'ja' || normalizedTarget === 'ko';
  return parts.join(cjk ? '' : ' ');
}

function mergeStopSequences(
  value: unknown,
  additions: readonly string[],
): string[] {
  const existing = typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && Boolean(item))
      : [];
  return [...new Set([...existing, ...additions])];
}

function withHyMtStopSequences(
  body: Record<string, unknown>,
  model: string,
): Record<string, unknown> {
  if (!isHunyuanMtModel(model)) return body;
  return {...body, stop: mergeStopSequences(body.stop, HY_MT_STOP_SEQUENCES)};
}

/**
 * Hy-MT 系列是单轮专用翻译模型：发送 system 消息或 <source> XML 包装会触发
 * 首 token 立即命中停词（返回空内容）、泄漏 <target>/<response> 标签或对短 UI 文本进行对话式回复。
 * 因此使用官方单轮 user 翻译模板，对短词组使用词组提示并按原文长度限制 max_tokens，
 * 防止按钮/标签类短文本触发长篇续写并阻塞本机 Ollama 队列。
 */
function buildHyMtRequest(
  endpoint: ResolvedOpenAICompatibleEndpoint,
  payload: OpenAICompatiblePayload,
  origin: string,
  targetLanguage: string,
  options: {temperature?: number; fallbackTemplate?: boolean} = {},
): Record<string, unknown> {
  const {temperature = 0, fallbackTemplate = false} = options;
  const preserveSlots = /___FLUENTREAD_[a-z0-9_-]+_\d+_(?:BEGIN|END)___/iu.test(origin);
  const shortPhrase = isHyMtShortPhrase(origin, preserveSlots);
  const maxTokens = Math.min(2048, Math.max(48, Math.ceil(origin.length * 2.5) + 32));
  // 仅对首次请求的短词组启用换行停词，避免长段落或备用重试因首 token 输出换行而直接返回空串。
  const extraStops = shortPhrase && !fallbackTemplate ? ['\n', '<br>'] : ['<br>'];
  const base = withHyMtStopSequences(normalizeChatCompletionRequest(endpoint.endpoint, {
    ...payload,
    messages: [
      {role: 'user', content: buildHyMtUserPrompt(origin, targetLanguage, preserveSlots, fallbackTemplate)},
    ],
    temperature,
    max_tokens: maxTokens,
    stream: false,
    tools: undefined,
    tool_choice: undefined,
    response_format: undefined,
    stream_options: undefined,
  }), payload.model);
  return {...base, stop: mergeStopSequences(base.stop, extraStops)};
}

function parsePayload(body: string): OpenAICompatiblePayload {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new LlmTransportError('大模型请求体生成失败，请检查自定义请求体配置。', {
      kind: 'bad-request',
      retryable: false,
    });
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new LlmTransportError('大模型请求体必须是 JSON 对象。', {
      kind: 'bad-request',
      retryable: false,
    });
  }

  const candidate = payload as Record<string, unknown>;
  if (typeof candidate.model !== 'string' || !candidate.model.trim()) {
    throw new LlmTransportError('模型尚未配置，请前往设置页面进行检查。', {
      kind: 'bad-request',
      retryable: false,
    });
  }
  if (!Array.isArray(candidate.messages)) {
    throw new LlmTransportError('自定义请求体中的 messages 必须是数组。', {
      kind: 'bad-request',
      retryable: false,
    });
  }

  return {
    ...candidate,
    model: candidate.model.trim(),
    messages: candidate.messages,
  };
}

function providerHeaders(service: string, apiKey: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  if (service === services.azureOpenai && apiKey) headers['api-key'] = apiKey;
  if (service === services.openrouter) {
    headers['HTTP-Referer'] = 'https://read.thinkstu.com';
    headers['X-Title'] = 'FluentRead';
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

interface OpenAICompatibleResponseBody {
  model?: unknown;
  usage?: unknown;
  choices?: Array<{message?: {content?: unknown}; finish_reason?: unknown}>;
}

function nonNegativeToken(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** 只把 SDK 能安全解析的数值 usage 字段放回响应，兼容字符串等非标准元数据。 */
function sanitizeUsageForAiSdk(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const usage: Record<string, unknown> = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cached_tokens'] as const) {
    const token = nonNegativeToken(source[key]);
    if (token !== undefined) usage[key] = token;
  }

  const promptDetails = source.prompt_tokens_details;
  if (promptDetails && typeof promptDetails === 'object' && !Array.isArray(promptDetails)) {
    const details: Record<string, number> = {};
    for (const key of ['cached_tokens', 'cache_write_tokens'] as const) {
      const token = nonNegativeToken((promptDetails as Record<string, unknown>)[key]);
      if (token !== undefined) details[key] = token;
    }
    if (Object.keys(details).length > 0) usage.prompt_tokens_details = details;
  }

  const completionDetails = source.completion_tokens_details;
  if (completionDetails && typeof completionDetails === 'object' && !Array.isArray(completionDetails)) {
    const reasoningTokens = nonNegativeToken(
      (completionDetails as Record<string, unknown>).reasoning_tokens,
    );
    if (reasoningTokens !== undefined) {
      usage.completion_tokens_details = {reasoning_tokens: reasoningTokens};
    }
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

async function normalizeSuccessfulTextResponse(
  response: Response,
): Promise<{response: Response; body?: OpenAICompatibleResponseBody}> {
  if (!response.ok) return {response};

  try {
    const body = await response.clone().json() as OpenAICompatibleResponseBody;
    const choice = body?.choices?.[0];
    const content = choice?.message?.content;
    const finishReason = choice?.finish_reason;
    if (typeof content !== 'string') return {response, body};

    // FluentRead 只消费文本。这里重建旧适配器接受的最小响应结构，避免非标准可选元数据
    // （例如字符串形式的 token 数量）导致 SDK 拒绝原本有效的翻译；有效数值 usage
    // 会继续交给 SDK，并同时由本地统计观察器读取。
    const normalizedBody: Record<string, unknown> = {
      choices: [{
        message: {role: 'assistant', content},
        finish_reason: typeof finishReason === 'string' ? finishReason : null,
      }],
    };
    const sanitizedUsage = sanitizeUsageForAiSdk(body.usage);
    if (sanitizedUsage) normalizedBody.usage = sanitizedUsage;
    if (typeof body.model === 'string' && body.model.trim()) normalizedBody.model = body.model.trim();
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.set('content-type', 'application/json');
    // 克隆已读完且下游改读重建响应，原始 tee 分支不会再被消费；立即丢弃其缓存。
    cancelUnreadResponseBody(response);
    return {
      response: new Response(JSON.stringify(normalizedBody), {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
      body,
    };
  } catch {
    return {response};
  }
}

function compatibilityFetch(
  endpoint: ResolvedOpenAICompatibleEndpoint,
  request: AiSdkTranslationRequest,
  requestedModel: string,
) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const startedAt = Date.now();
    let result: {response: Response; normalized: Awaited<ReturnType<typeof normalizeSuccessfulTextResponse>>};
    try {
      const schedulerContext = getTranslationRequestScheduler(request);
      const identity = {...schedulerContext?.identity,
        service: request.serviceOverride || schedulerContext?.identity?.service, model: requestedModel};
      const fetchAttempt = (attemptLease?: TranslationRequestLease) => {
        // 使用独立的传输 signal：错误正文超限时可终止真实 fetch，且不把这次局部
        // 终止误当作调用方取消（原始 signal 仍负责调度和错误归属）。
        const callerSignal = init?.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
        const transport = new AbortController();
        const onAbort = () => transport.abort(callerSignal?.reason);
        if (callerSignal?.aborted) onAbort();
        else callerSignal?.addEventListener('abort', onAbort, {once: true});
        let drained: Promise<void> | undefined;
        const settlement = (async () => {
          const upstream = await runtimeFetch(endpoint.exactEndpoint || input, {...init, signal: transport.signal}, {
            errorBodyLimit: OPENAI_ERROR_BODY_LIMIT,
          });
          schedulerContext?.scheduler.observeResponse(identity, upstream);
          let response = upstream;
          if (!response.ok) {
            const bounded = boundErrorResponse(response, callerSignal ?? undefined, () => transport.abort());
            drained = bounded.drained;
            response = await bounded.result;
          }
          const normalized = await normalizeSuccessfulTextResponse(response);
          return {response, normalized};
        })();
        // 给调用方返回有界错误不代表不合作的底层传输已结束；同时持有真实
        // attempt 与旧外层槽直到原 reader 的 EOF/异常，不由超时提前释放槽位。
        const lifecycle = settlement.then(
          async value => {await drained; return value;},
          async error => {await drained; throw error;},
        ).finally(() => callerSignal?.removeEventListener('abort', onAbort));
        attemptLease?.holdUntil(lifecycle);
        schedulerContext?.lease?.holdUntil(lifecycle);
        void lifecycle.catch(() => undefined);
        return settlement;
      };
      result = schedulerContext
        ? await schedulerContext.scheduler.scheduleAttempt(fetchAttempt, {
            signal: init?.signal ?? undefined,
            identity,
            countConcurrency: Boolean(schedulerContext.identity?.quotaScope),
          })
        : await fetchAttempt();
    } catch (error) {
      reportTranslationModelUsage(request, {
        startedAt,
        durationMs: Math.max(0, Date.now() - startedAt),
        actualModel: requestedModel,
        outcome: init?.signal?.aborted ? 'cancelled' : 'error',
        usageAvailability: 'unreported',
      });
      throw error;
    }

    const {response, normalized} = result;
    const usage = normalizeOpenAICompatibleUsage(normalized.body?.usage, normalized.body?.model ?? requestedModel);
    reportTranslationModelUsage(request, {
      ...usage,
      startedAt,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome: response.status === 408 ? 'timeout' : response.ok ? 'success' : 'error',
      statusCode: response.status,
    });
    if (!response.ok && getTranslationImageInput(request)) {
      const error = await createImageInputHttpError(response);
      if ((error as {imageInputUnsupported?: boolean}).imageInputUnsupported) {
        cancelUnreadResponseBody(response);
        throw error;
      }
    }
    return normalized.response;
  };
}

function normalizedTimeout(value: number | undefined, configuredTimeout: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return normalizeAiRequestTimeoutMs(configuredTimeout);
  // 显式数值可能是事务剩余预算，不能使用设置的最小值抬高，也不能按旧 120 秒上限截断。
  return Math.max(1, Math.floor(value));
}

function createRequestAbortContext(timeoutMs: number, callerSignal?: AbortSignal) {
  const controller = new AbortController();
  let abortedByCaller = false;
  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  if (callerSignal?.aborted) onCallerAbort();
  else callerSignal?.addEventListener('abort', onCallerAbort, {once: true});

  // 避免依赖 AI SDK 的 AbortSignal.timeout，使扩展在支持 AbortController、
  // 但尚不支持该新辅助方法的浏览器中仍能使用。
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    abortedByCaller: () => abortedByCaller,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

export interface OpenAICompatibleCall {
  readonly endpoint: ResolvedOpenAICompatibleEndpoint;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly requestBody: Record<string, unknown>;
  readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
  readonly maxRetries: number;
}

export interface OpenAICompatibleExecution {
  run(call: OpenAICompatibleCall): Promise<string>;
  normalizeError(service: string, error: unknown, secrets: readonly string[], callerAborted: boolean): LlmTransportError;
}

/** 执行和归一错误先于外层 finally 清理，避免异常分支改变调用方取消归属。 */
async function runPreparedRequest(
  call: OpenAICompatibleCall,
  execution: OpenAICompatibleExecution,
  service: string,
  secrets: readonly string[],
  callerAborted: () => boolean,
): Promise<string> {
  try {
    const text = contentPostHandler(await execution.run(call) || '');
    if (!text) throw new LlmTransportError('翻译服务已响应，但没有返回有效译文。', {kind: 'response', retryable: false});
    return text;
  } catch (error) {
    throw error instanceof LlmTransportError || (error as {imageInputUnsupported?: boolean})?.imageInputUnsupported
      ? error : execution.normalizeError(service, error, secrets, callerAborted());
  }
}

async function translateSingle(
  request: AiSdkTranslationRequest,
  service: string,
  origin: string,
  current: TranslationProviderConfigSnapshot,
  execution: OpenAICompatibleExecution,
): Promise<string> {
  let endpoint: ResolvedOpenAICompatibleEndpoint;
  try {
    endpoint = resolveOpenAICompatibleEndpoint(service, current);
  } catch (error) {
    throw new LlmTransportError(
      error instanceof Error ? error.message : String(error),
      {kind: 'bad-request', retryable: false},
    );
  }
  const customHeaders = parseCustomHeaders(isCustomOpenAIProviderId(service) ? current.customHeaders?.[service] : undefined);
  if (!customHeaders) throw new LlmTransportError('自定义请求头必须是有效的 JSON 对象，头名称和值必须符合 HTTP 格式。', {
    kind: 'bad-request', retryable: false,
  });
  const apiKey = current.token[service]?.trim() || '';
  const imageInput = getTranslationImageInput(request);
  const payload = parsePayload(commonMsgTemplate({
      origin,
      context: request.pageContext,
      subtitleContext: request.subtitleContext,
      prompt: request.summaryPrompt,
      systemPrompt: request.summarySystemPrompt,
      serviceOverride: service,
      targetLanguage: request.targetLanguage,
      modelOverride: request.modelOverride,
      current,
      thinkingOverride: request.thinkingOverride,
      imageInput,
  }
  ));

  // 必须在 customBody 合并及 model 去空白之后处理，覆盖自定义模型、历史快照和
  // 自定义 OpenAI 服务直连官方 API；只改本次 payload，不改保存的别名及 Thinking 偏好。
  payload.model = resolveOfficialMimoModel(endpoint.endpoint, payload.model);

  // 协议的 stream 标记由 SDK 管理。自定义请求体仍可替换 model/messages，并添加任意
  // OpenAI 兼容 provider 字段，但不能绕过解析器把 generateText 调用切换为 SSE。
  const hyMtRequest = isHunyuanMtModel(payload.model) && !imageInput && !request.summaryPrompt;
  const requestBody = hyMtRequest
    ? buildHyMtRequest(endpoint, payload, origin, request.targetLanguage || current.to)
    : withHyMtStopSequences(normalizeChatCompletionRequest(
      endpoint.endpoint,
      {...payload, stream: false},
    ), payload.model);
  const abortContext = createRequestAbortContext(
    normalizedTimeout(request.requestTimeoutMs, current.aiRequestTimeoutMs),
    request.abortSignal,
  );

  try {
    const call: OpenAICompatibleCall = {
      endpoint,
      apiKey: service === services.azureOpenai ? undefined : apiKey || undefined,
      headers: providerHeaders(service, apiKey),
      requestBody,
      fetch: (input, init) => compatibilityFetch(endpoint, request, payload.model)(input, {
        ...init, headers: mergeCustomHeaders(init?.headers, customHeaders),
      }),
      signal: abortContext.signal,
      maxRetries: current.translationMaxRetries === undefined
        ? AI_SDK_MAX_RETRIES
        : normalizeTranslationMaxRetries(current.translationMaxRetries),
    };
    const run = async (nextCall: OpenAICompatibleCall) => {
      const result = await runPreparedRequest(
        nextCall, execution, service,
        [apiKey, ...Object.values(customHeaders)], abortContext.abortedByCaller);
      if (!hyMtRequest) return result;
      const cleaned = stripHallucinatedHtmlTags(origin, result);
      if (!cleaned) {
        throw new LlmTransportError('翻译服务已响应，但没有返回有效译文。', {kind: 'response', retryable: false});
      }
      return cleaned;
    };
    const effectiveTarget = request.targetLanguage || current.to;
    const runHyMtSingleSegment = async (segment: string, depth: number): Promise<string> => {
      try {
        return await run({
          ...call,
          requestBody: buildHyMtRequest(endpoint, payload, segment, effectiveTarget),
        });
      } catch (error) {
        if (!(error instanceof LlmTransportError) || error.kind !== 'response') throw error;
        try {
          return await run({
            ...call,
            requestBody: buildHyMtRequest(
              endpoint,
              payload,
              segment,
              effectiveTarget,
              {temperature: 0.3, fallbackTemplate: true},
            ),
          });
        } catch (fallbackError) {
          if (!(fallbackError instanceof LlmTransportError) || fallbackError.kind !== 'response' || depth >= 3) {
            throw fallbackError;
          }
          const pieces = depth === 0 ? splitHyMtSentences(segment) : [];
          const nextPieces = pieces.length >= 2 ? pieces : (splitHyMtClauseInHalf(segment) ?? []);
          if (!nextPieces.length) throw fallbackError;
          const translatedPieces: string[] = [];
          for (const piece of nextPieces) {
            translatedPieces.push(await runHyMtSingleSegment(piece, depth + 1));
          }
          return joinHyMtSentenceTranslations(translatedPieces, effectiveTarget);
        }
      }
    };

    if (!hyMtRequest) return await run(call);

    const runHyMtSingleParagraph = async (text: string): Promise<string> => {
      if (!text.trim()) return text;
      const leading = text.match(/^[ \t]*/u)?.[0] ?? '';
      const trailing = text.match(/[ \t]*$/u)?.[0] ?? '';
      const core = text.trim();
      let translatedCore = await runHyMtSingleSegment(core, 0);
      if (isLikelyTranslationPromptEcho(translatedCore, core) || isHyMtShortPhraseHallucination(core, translatedCore)) {
        translatedCore = await run({
          ...call,
          requestBody: buildHyMtRequest(
            endpoint,
            payload,
            core,
            effectiveTarget,
            {temperature: 0.3, fallbackTemplate: true},
          ),
        });
      }
      return `${leading}${translatedCore}${trailing}`;
    };

    /** 按原有换行符拆分多段文本逐段翻译并原样拼回换行，避免侧边栏/多段文本丢失段落结构。 */
    const runHyMtCleanText = async (text: string): Promise<string> => {
      if (!text.trim()) return text;
      if (!/[\r\n]/u.test(text)) return runHyMtSingleParagraph(text);
      const tokens = text.split(/(\r?\n+)/u);
      let assembled = '';
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        if (index % 2 === 1) {
          assembled += token;
        } else {
          assembled += await runHyMtSingleParagraph(token);
        }
      }
      return assembled;
    };

    const slotBlocks = parseHyMtSlotBlocks(origin);
    if (slotBlocks) {
      let assembled = '';
      for (const block of slotBlocks.blocks) {
        const translatedBlock = await runHyMtCleanText(block.text);
        assembled += `${block.prefix}${block.startMarker}${translatedBlock}${block.endMarker}`;
      }
      return `${assembled}${slotBlocks.suffix}`;
    }

    return runHyMtCleanText(origin);
  } finally {
    abortContext.cleanup();
  }
}

export async function translateOpenAICompatible(
  request: AiSdkTranslationRequest,
  execution: OpenAICompatibleExecution,
): Promise<string | string[]> {
  const current = requireTranslationProviderConfig(request);
  const service = request.serviceOverride || current.service;
  const requestBudget = normalizedTimeout(request.requestTimeoutMs, current.aiRequestTimeoutMs);
  if (!Array.isArray(request.origin)) {
    return translateSingle({...request, requestTimeoutMs: requestBudget}, service, request.origin, current, execution);
  }

  // AI 服务很少接收批量消息，但图片翻译会提供这类输入。每次仅允许一个上游请求在途，
  // 避免单个后台队列租约绕过 FluentRead 的并发上限。
  const translations: string[] = [];
  const deadline = Date.now() + requestBudget;
  for (const origin of request.origin) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new LlmTransportError('当前翻译服务请求超时，请稍后重试。', {
        kind: 'timeout',
        retryable: true,
      });
    }
    translations.push(await translateSingle(
      {...request, requestTimeoutMs: remaining},
      service,
      origin,
      current,
      execution,
    ));
  }
  return translations;
}
