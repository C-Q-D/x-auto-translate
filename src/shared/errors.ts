export type ErrorCode =
  | 'X_NATIVE_UNAVAILABLE'
  | 'X_NATIVE_RATE_LIMITED'
  | 'CANCELLED'
  | 'INVALID_RESPONSE'
  | 'NETWORK_ERROR'
  | 'CHROME_OFFLINE_UNAVAILABLE'
  | 'CHROME_OFFLINE_NEEDS_DOWNLOAD'
  | 'CHROME_OFFLINE_DOWNLOADING'
  | 'CHROME_OFFLINE_ERROR';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  httpStatus?: number;
  sourceLanguage?: string;
  fallbackFromCode?: ErrorCode;
  offlineStage?: 'availability' | 'download' | 'translate';
}

export interface TranslationEntityUrl {
  indices: [number, number];
  url: string;
  expandedUrl?: string;
  displayUrl?: string;
}

export interface TranslationEntityMention {
  indices: [number, number];
  screenName: string;
  name?: string;
}

export interface TranslationEntityHashtag {
  indices: [number, number];
  text: string;
}

export interface TranslatedPost {
  tweetId: string;
  text: string;
  entities: {
    urls: TranslationEntityUrl[];
    userMentions: TranslationEntityMention[];
    hashtags: TranslationEntityHashtag[];
  };
}

export type FreeTierProvider = 'x-native' | 'chrome-offline';

export interface FreeTierTranslation {
  provider: FreeTierProvider;
  translated: TranslatedPost;
}

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: StructuredError };

export function okResult<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function errResult<T>(
  code: ErrorCode,
  message: string,
  httpStatus?: number,
  sourceLanguage?: string,
  offlineStage?: StructuredError['offlineStage'],
): Result<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(sourceLanguage !== undefined ? { sourceLanguage } : {}),
      ...(code === 'CHROME_OFFLINE_ERROR' && offlineStage !== undefined ? { offlineStage } : {}),
    },
  };
}

export type OpenAIErrorCode =
  | 'OPENAI_NOT_CONFIGURED'
  | 'OPENAI_INVALID_BASE_URL'
  | 'OPENAI_INVALID_API_KEY'
  | 'OPENAI_PERMISSION_DENIED'
  | 'OPENAI_PERMISSION_NEEDS_GESTURE'
  | 'OPENAI_AUTH_FAILED'
  | 'OPENAI_QUOTA_EXCEEDED'
  | 'OPENAI_RATE_LIMITED'
  | 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND'
  | 'OPENAI_BAD_REQUEST'
  | 'OPENAI_UNSUPPORTED_THINKING_OFF'
  | 'OPENAI_UNSUPPORTED_REASONING'
  | 'OPENAI_SERVER_ERROR'
  | 'OPENAI_REDIRECT_BLOCKED'
  | 'OPENAI_TIMEOUT'
  | 'OPENAI_NETWORK_ERROR'
  | 'OPENAI_INVALID_RESPONSE'
  | 'OPENAI_CANCELLED';

export type BaseUrlErrorDetail =
  | 'ipv6_loopback'
  | 'http_non_loopback'
  | 'trailing_dot'
  | 'credentials'
  | 'query_or_hash'
  | 'control_chars'
  | 'malformed';

export interface OpenAIError {
  code: OpenAIErrorCode;
  message: string;
  httpStatus?: number;
  missingFields?: ReadonlyArray<'baseUrl' | 'apiKey' | 'model'>;
  configSaved?: boolean;
  configSuperseded?: boolean;
  fallbackOpened?: boolean;
  skipSave?: boolean;
  action?: 'test' | 'list_models';
}

export type OpenAIResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: OpenAIError };

const openAIConfigFieldLabels = {
  baseUrl: '接口地址',
  apiKey: '密钥',
  model: '模型名',
};

export function formatOpenAIErrorMessage(
  code: OpenAIErrorCode,
  options?: {
    httpStatus?: number;
    missingFields?: ReadonlyArray<'baseUrl' | 'apiKey' | 'model'>;
    detail?: BaseUrlErrorDetail;
    configSaved?: boolean;
    configSuperseded?: boolean;
    fallbackOpened?: boolean;
    skipSave?: boolean;
    action?: 'test' | 'list_models';
  },
): string {
  switch (code) {
    case 'OPENAI_NOT_CONFIGURED': {
      const labels = options?.missingFields?.map((field) => openAIConfigFieldLabels[field]);
      return labels?.length ? `请先填写：${labels.join('、')}` : '未配置模型，请点击扩展图标完成配置';
    }
    case 'OPENAI_INVALID_BASE_URL':
      switch (options?.detail) {
        case 'ipv6_loopback':
          return '暂不支持方括号 IPv6 地址，本机服务请改用 http://127.0.0.1 或 http://localhost';
        case 'http_non_loopback':
          return '仅支持 https:// 远程地址，或本机 http://localhost / http://127.0.0.1';
        case 'credentials':
          return '接口地址不能包含内嵌用户名或密码';
        case 'query_or_hash':
          return '接口地址不能包含查询参数（?）或锚点（#）';
        case 'trailing_dot':
          return '接口地址主机名不能以点号（.）结尾';
        case 'control_chars':
          return '接口地址不能包含换行或控制字符';
        default:
          return '接口地址格式无效，请填写有效的 https:// 地址或本机 http://localhost / http://127.0.0.1';
      }
    case 'OPENAI_INVALID_API_KEY':
      return '密钥包含不支持的字符（不能含换行、控制字符或非 ISO-8859-1 字符），请重新复制后粘贴';
    case 'OPENAI_PERMISSION_DENIED':
      return '未授予该模型域名的访问权限，未发起请求';
    case 'OPENAI_PERMISSION_NEEDS_GESTURE':
      if (options?.action === 'list_models' || options?.skipSave === true) {
        return options.fallbackOpened === false
          ? '未覆盖已保存模型，且未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标完成一次性域名授权后重试'
          : '未覆盖已保存模型，请在新打开的独立窗口中重新打开对应配置并点击按钮完成一次性域名授权';
      }
      if (options?.configSuperseded === true) {
        return options.fallbackOpened === false
          ? '检测到期间已有更新的配置并已保留，但未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标核对并点击「测试连接」完成一次性域名授权'
          : '检测到期间已有更新的配置并已保留，请在新打开的独立窗口中核对后点击「测试连接」完成一次性域名授权';
      }
      if (options?.fallbackOpened === false) {
        return options.configSaved === false
          ? '配置自动保存失败且未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标，重新核对并点击「测试连接」完成一次性域名授权'
          : '已保存配置，但未能自动打开独立窗口，请切换到非 X 标签页后点击扩展图标，再次点击「测试连接」完成一次性域名授权';
      }
      return options?.configSaved === false
        ? '配置自动保存失败，请在新打开的独立窗口中重新核对后点击「测试连接」完成一次性域名授权'
        : '已保存配置，请在新打开的独立窗口中再次点击「测试连接」完成一次性域名授权';
    case 'OPENAI_AUTH_FAILED':
      return '鉴权失败（密钥无效或无权限），请检查 API Key';
    case 'OPENAI_QUOTA_EXCEEDED':
      return '模型账户额度不足或已欠费，请检查账户余额';
    case 'OPENAI_RATE_LIMITED':
      return '请求过于频繁，触发接口限流，请稍后重试';
    case 'OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND':
      return options?.action === 'list_models'
        ? '模型列表接口不可用，请核对接口地址，也可直接手动输入模型名'
        : '接口地址或模型名不可用，请核对 Base URL 与 Model';
    case 'OPENAI_BAD_REQUEST':
      return options?.action === 'list_models'
        ? '获取模型列表请求被拒绝，请核对接口地址，也可直接手动输入模型名'
        : '请求参数不被接口接受，请检查模型名与接口格式（需兼容 Chat Completions）';
    case 'OPENAI_UNSUPPORTED_THINKING_OFF':
      return '当前模型不支持关闭思考，建议改选「极低」「低」或「默认」';
    case 'OPENAI_UNSUPPORTED_REASONING':
      return '当前模型不支持所选推理强度，建议改选其他档位或「默认」';
    case 'OPENAI_SERVER_ERROR':
      return '模型服务暂时异常，请稍后重试';
    case 'OPENAI_REDIRECT_BLOCKED':
      return '接口发生跳转，为保护密钥已中止请求，请填写最终直连地址';
    case 'OPENAI_TIMEOUT':
      return '连接超时，请检查网络或接口响应速度';
    case 'OPENAI_NETWORK_ERROR':
      return '接口地址不可达或网络异常，请检查地址与网络连接';
    case 'OPENAI_INVALID_RESPONSE':
      return options?.action === 'list_models'
        ? '接口未返回有效的模型列表（或列表过大），可直接手动输入模型名'
        : '接口返回内容无效（非标准 Chat Completions 响应），请检查接口地址';
    case 'OPENAI_CANCELLED':
      return '请求已取消';
  }
}

export function openAIOkResult<T>(data: T): OpenAIResult<T> {
  return { ok: true, data };
}

export function openAIErrResult<T>(error: OpenAIError): OpenAIResult<T> {
  return { ok: false, error };
}
