// Shared UI for API-key and subscription-agent execution modes.
import { getAppState, addLog, sanitizeHTML, getTextLength, getStorageManager, getProgressManager } from './core.js';
import { createPreviewPayload, sameUserRequest } from './posting.js';
import { displayPreviewInModal } from './preview.js';
import { agentStatusSignature, classifyAgentConnect, describeAgentConnect } from './agent-connect-state.js';
import { agentSelectLabel, findProfileByIdOrAlias } from './agent-connect-state.js';
import { runAgentConnect } from './agent-connect-flow.js';
import { askAppConfirm } from './app-confirm-modal.js';

const MODAL_ID = 'codexWorkshopModal';
const INSTALL_MODAL_ID = 'agentInstallModal';
const ENTRY_ID = 'codexWorkshopEntry';
const STYLE_ID = 'codexWorkshopStyles';
const SETTINGS_SECTION_ID = 'agentModeSettingsSection';
const ENTRY_STATUS_ID = 'codexWorkshopEntryStatus';
const AGENT_STATUS_ID = 'codexAgentStatusPanel';
const AGENT_LOGIN_COMMAND_ID = 'codexAgentLoginCommand';
const AGENT_PROFILE_SELECT_ID = 'codexAgentProfileSelect';
const SETTINGS_PROFILE_SELECT_ID = 'agentModeSettingsProfileSelect';
const SETTINGS_PROFILE_START_LOGIN_ID = 'agentModeSettingsStartLogin';
const SETTINGS_PROFILE_REFRESH_ID = 'agentModeSettingsRefresh';
const SETTINGS_PROFILE_COMMAND_ID = 'agentModeSettingsLoginCommand';
const AGENT_RUN_STATUS_ID = 'codexAgentRunStatus';
const RUN_AGENT_JOB_BTN_ID = 'runCodexAgentJobBtn';
/**
 * 🤖 v3.8.608 — 에이전트 제공자 정규화.
 *
 * 예전엔 곳곳에서 `p === 'claude' ? 'claude' : 'codex'` 로 적었다(이 파일에만 16곳).
 * 그 꼴은 **세 번째 제공자를 조용히 codex 로 떨어뜨린다** — 골라도 안 바뀌고 에러도 없다.
 * 표를 하나 두고 전부 여기를 지나게 한다.
 */
const AGENT_PROVIDER_IDS = ['codex', 'claude', 'gemini', 'muse-code'];
const AGENT_PROVIDER_LABELS = { codex: 'Codex', claude: 'Claude Code', gemini: 'Antigravity CLI', 'muse-code': 'Muse Code' };
function normalizeAgentProviderId(value) {
  const raw = String(value || '').toLowerCase();
  return AGENT_PROVIDER_IDS.includes(raw) ? raw : 'codex';
}
function agentProviderLabel(value) {
  return AGENT_PROVIDER_LABELS[normalizeAgentProviderId(value)];
}

const EXECUTION_MODE_KEY = 'leadernamExecutionMode';
const ACTIVE_AGENT_PROVIDER_KEY = 'leadernamActiveAgentProvider';
/** 에이전트별로 고른 모델 { claude: 'claude-sonnet-5-5', codex: 'gpt-6-astra' } */
const AGENT_MODELS_KEY = 'leadernamAgentModels';
const ACTIVE_AGENT_PROFILE_IDS_KEY = 'leadernamActiveAgentProfileIds';
const ACTIVE_API_TEXT_PROVIDER_KEY = 'leadernamActiveApiTextProvider';
const ACTIVE_API_IMAGE_PROVIDER_KEY = 'leadernamActiveApiImageProvider';
const AGENT_IMAGE_SETTINGS_KEY = 'leadernamAgentImageSettings';
const USAGE_SETTINGS_KEY = 'agentModeUsageSettings';
const USAGE_STATE_KEY = 'agentModeUsageState';
const USAGE_WINDOW_DEFAULT_HOURS = 5;
const DEFAULT_USAGE_LIMITS = {
  codex: 24,
  claude: 24,
};
const DEFAULT_AGENT_IMAGE_SETTINGS = {
  policy: 'all',
  thumbnailTextMode: 'include',
};
const AGENT_IMAGE_POLICY_OPTIONS = [
  { value: 'all', label: '썸네일+소제목 전체', hint: '썸네일 1장과 본문 H2 전체' },
  { value: 'thumbnail-only', label: '썸네일만', hint: '본문 이미지는 만들지 않음' },
  { value: 'odd-only', label: '홀수 소제목', hint: '썸네일 + 1, 3, 5번 H2' },
  { value: 'even-only', label: '짝수 소제목', hint: '썸네일 + 2, 4번 H2' },
  { value: 'none', label: '이미지 없음', hint: '글만 생성' },
];

const state = {
  payload: null,
  articleTask: '',
  imageTask: '',
  activeAgentProfileIds: {},
  agentStatus: null,
  usageTimer: null,
  loginPollTimer: null,
  loginPollStartedAt: 0,
  installRunning: false,
  executionMode: 'api',
  activeAgentProvider: 'codex',
  activeApiTextProvider: 'gemini',
  activeApiImageProvider: 'stability',
  executionReadiness: null,
  executionReadinessPending: false,
};

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHtml(value = '') {
  const temp = document.createElement('div');
  temp.innerHTML = String(value);
  return (temp.textContent || temp.innerText || '').trim();
}

function getBridgeApi() {
  return window.electronAPI || window.blogger || null;
}

function updateAgentProgress(percent, message, type = 'info') {
  const safePercent = Math.max(0, Math.min(100, Number(percent) || 0));
  try {
    window.updateAgentProgressUI?.(safePercent, message, type);
  } catch (error) {
    console.warn('[CODEX-WORKSHOP] agent progress UI bridge failed:', error);
  }
  try {
    const progressManager = getProgressManager?.();
    progressManager?.updateProgress?.(safePercent, safePercent, message);
    progressManager?.updateStatus?.(message);
  } catch (error) {
    console.warn('[CODEX-WORKSHOP] progress update failed:', error);
  }

  try {
    const fallback = window.fallbackProgressModal;
    if (fallback?.progressBar) fallback.progressBar.style.width = `${safePercent}%`;
    if (fallback?.progressText) fallback.progressText.textContent = `${Math.round(safePercent)}%`;
    if (fallback?.progressStatus) fallback.progressStatus.textContent = message || '';
  } catch (error) {
    console.warn('[CODEX-WORKSHOP] fallback progress update failed:', error);
  }

  if (message) addLog(message, type);
}

function appendAgentGeneratedImagePreview(image = {}) {
  try {
    window.appendAgentGeneratedImageUI?.(image);
  } catch (error) {
    console.warn('[CODEX-WORKSHOP] agent image preview bridge failed:', error);
  }
}

function isMaxAgentAllowed(status = state.agentStatus) {
  return status?.ok === true && status?.allowed === true;
}

function getStorage() {
  try {
    return getStorageManager();
  } catch {
    return null;
  }
}

const API_TEXT_PROVIDERS = [
  {
    id: 'gemini',
    label: 'Gemini',
    keyIds: ['geminiKey'],
    dashboardUrl: 'https://aistudio.google.com/app/apikey',
    billingUrl: 'https://aistudio.google.com/plan_information',
    note: 'Google AI Studio/API 사용량 기준',
  },
  {
    id: 'openai',
    label: 'OpenAI API',
    keyIds: ['openaiKey'],
    dashboardUrl: 'https://platform.openai.com/api-keys',
    billingUrl: 'https://platform.openai.com/usage',
    note: 'Platform 사용량/크레딧 기준',
  },
  {
    id: 'claude',
    label: 'Anthropic API',
    keyIds: ['claudeKey'],
    dashboardUrl: 'https://console.anthropic.com/settings/keys',
    billingUrl: 'https://console.anthropic.com/settings/usage',
    note: 'Console 사용량/크레딧 기준',
  },
  {
    id: 'perplexity',
    label: 'Perplexity API',
    keyIds: ['perplexityKey'],
    dashboardUrl: 'https://www.perplexity.ai/settings/api',
    billingUrl: 'https://www.perplexity.ai/settings/api',
    note: 'Perplexity API 크레딧 기준',
  },
];

const API_IMAGE_PROVIDERS = [
  {
    id: 'stability',
    label: 'Stability',
    keyIds: ['stabilityApiKey', 'stabilityApiKeyHidden'],
    dashboardUrl: 'https://platform.stability.ai/account/keys',
    billingUrl: 'https://platform.stability.ai/account/credits',
    note: '이미지 크레딧 기준',
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    keyIds: ['deepInfraApiKey'],
    dashboardUrl: 'https://deepinfra.com/dash/api_keys',
    billingUrl: 'https://deepinfra.com/dash/billing',
    note: '이미지/텍스트 API 과금 기준',
  },
  {
    id: 'openai-image',
    label: 'OpenAI Image',
    keyIds: ['dalleApiKey', 'openaiKey'],
    dashboardUrl: 'https://platform.openai.com/api-keys',
    billingUrl: 'https://platform.openai.com/usage',
    note: 'OpenAI Platform 이미지 사용량 기준',
  },
];

const AGENT_PROVIDER_META = {
  codex: {
    id: 'codex',
    label: 'Codex',
    title: 'Codex 구독 Agent',
    profileButton: 'Codex 계정 준비',
    upgradeUrl: 'https://chatgpt.com/explore/pro?utm_internal_source=openai_developers_codex',
    planUrl: 'https://chatgpt.com/pricing',
    analyticsUrl: 'https://chatgpt.com/codex/cloud/settings/analytics',
    docsUrl: 'https://developers.openai.com/codex/pricing',
    measuredStatus: '개인 Plus/Pro 구독의 실시간 잔여량은 공개 CLI/API로 제공되지 않습니다. Business/Enterprise는 관리자 Analytics에서 실측 사용량을 확인할 수 있습니다.',
    estimateText: '글/이미지 생성 가능 개수는 실제 남은 구독량을 알 수 없어서 계산하지 않습니다. 앱은 생성 성공/실패와 로컬 작업 기록만 표시합니다.',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    title: 'Claude Code 구독 Agent',
    profileButton: 'Claude 계정 준비',
    upgradeUrl: 'https://claude.ai/upgrade',
    planUrl: 'https://claude.ai/settings/billing',
    analyticsUrl: 'https://claude.ai/settings/billing',
    docsUrl: 'https://support.claude.com/en/articles/8324991-about-claude-s-pro-plan-usage',
    measuredStatus: 'Claude Pro/Max는 5시간 세션 기준으로 리셋되지만 메시지 길이, 모델, 기능, 현재 용량에 따라 달라져 남은 개수를 외부 앱에서 정확히 계산할 수 없습니다.',
    estimateText: '남은 글/이미지 개수는 표시하지 않습니다. 대신 공식 플랜 화면과 Claude Code 로그인 상태, 이 앱의 작업 기록만 분리해서 보여줍니다.',
  },
  'muse-code': {
    id: 'muse-code', label: 'Muse Code', title: 'Muse Code 구독 Agent', profileButton: 'Meta 계정 준비',
    upgradeUrl: 'https://dev.meta.ai/docs/muse-code/subscriptions',
    planUrl: 'https://dev.meta.ai/docs/muse-code/subscriptions',
    analyticsUrl: 'https://dev.meta.ai/docs/muse-code/subscriptions',
    docsUrl: 'https://dev.meta.ai/docs/muse-code',
    measuredStatus: '연결 확인으로 5시간 및 주간 구독 사용량을 확인할 수 있습니다.',
    estimateText: '글과 이미지가 같은 구독 한도를 씁니다. 구독이 확인되지 않으면 작업을 중지합니다.',
  },
  gemini: {
    id: 'gemini',
    label: 'Antigravity CLI',
    title: 'Antigravity CLI 구독 Agent',
    profileButton: 'Google 계정 준비',
    upgradeUrl: 'https://one.google.com/about/google-ai-plans/',
    planUrl: 'https://one.google.com/about/google-ai-plans/',
    analyticsUrl: 'https://antigravity.google/docs/cli/',
    docsUrl: 'https://antigravity.google/download/#antigravity-cli',
    measuredStatus: 'Antigravity CLI에서 로그인한 Google 계정을 사용합니다. 남은 사용량은 agy usage로 확인하세요.',
    estimateText: '남은 글/이미지 개수는 표시하지 않습니다. 로그인 상태와 이 앱의 작업 기록만 보여줍니다.',
  },
};

function openExternalUrl(url) {
  if (!url) return;
  const api = getBridgeApi();
  try {
    if (typeof api?.openExternal === 'function') {
      api.openExternal(url);
      return;
    }
    if (typeof api?.openLink === 'function') {
      api.openLink(url);
      return;
    }
  } catch {
    // fallback below
  }
  window.open(url, '_blank');
}

function loadExecutionPrefs() {
  const storage = getStorage();
  const savedMode = storage?.getSync?.(EXECUTION_MODE_KEY, true);
  const mode = savedMode === 'agent' ? 'agent' : 'api';
  const agentProvider = normalizeAgentProviderId(storage?.getSync?.(ACTIVE_AGENT_PROVIDER_KEY, true));
  const apiTextProvider = String(storage?.getSync?.(ACTIVE_API_TEXT_PROVIDER_KEY, true) || 'gemini');
  const apiImageProvider = String(storage?.getSync?.(ACTIVE_API_IMAGE_PROVIDER_KEY, true) || 'stability');
  const savedProfileIds = storage?.getSync?.(ACTIVE_AGENT_PROFILE_IDS_KEY, true) || {};

  state.executionMode = mode;
  state.activeAgentProvider = agentProvider;
  state.activeApiTextProvider = API_TEXT_PROVIDERS.some((item) => item.id === apiTextProvider) ? apiTextProvider : 'gemini';
  state.activeApiImageProvider = API_IMAGE_PROVIDERS.some((item) => item.id === apiImageProvider) ? apiImageProvider : 'stability';
  state.activeAgentProfileIds = normalizeAgentProfileSelectionMap(savedProfileIds);
  // 에이전트 안에서 고른 모델. 폐지된 모델 선택도 같은 제공자 안에서 복원한다.
  state.agentModels = (() => {
    const saved = storage?.getSync?.(AGENT_MODELS_KEY, true) || {};
    return normalizeAgentModelSelections(saved);
  })();
  return {
    mode: state.executionMode,
    agentProvider: state.activeAgentProvider,
    apiTextProvider: state.activeApiTextProvider,
    apiImageProvider: state.activeApiImageProvider,
    activeAgentProfileIds: state.activeAgentProfileIds,
    agentModels: state.agentModels,
    agentModel: String(state.agentModels?.[state.activeAgentProvider] || ''),
  };
}

/**
 * 🤖 v3.8.714 — 에이전트 안에서 모델을 고른다.
 *
 * 사장님: "에이전트 내에 모델선택이 가능하자나 페이블이나 오푸스 소넷 등등 … 코덱스도 이번에 아스트라나온것처럼"
 *
 * 목록은 메인(dist/core/agent-models)이 준다 — 화면이 따로 적으면 한쪽만 늙는다.
 * 저장은 여기 한 곳(prefs)에서만 하고, 발행 payload·비서가 이 값을 읽어 간다.
 */
export function normalizeAgentModelSelections(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  const models = { ...saved };
  // v3.8.766: 은퇴한 gpt-5.5 로 저장돼 있으면 앱 기본으로 옮긴다
  if (String(models.codex || '').trim() === 'gpt-5.5') models.codex = 'gpt-6.1-terra';
  const claude = String(models.claude || '').trim();
  if (/^claude-fable(?:-|$)/i.test(claude)) models.claude = 'claude-sonnet-5-5';
  else if (claude.toLowerCase() === 'claude-opus-5-6') models.claude = 'claude-opus-5-6';
  else if (/^claude-(haiku|sonnet|opus)(?:-|$)/i.test(claude)) {
    models.claude = `claude-${claude.split('-')[1].toLowerCase()}-5-5`;
  }
  return models;
}

function getAgentModel(provider) {
  const id = normalizeAgentProviderId(provider || state.activeAgentProvider);
  return String(state.agentModels?.[id] || '');
}

function setAgentModel(provider, model) {
  const id = normalizeAgentProviderId(provider || state.activeAgentProvider);
  state.agentModels = { ...(state.agentModels || {}), [id]: String(model || '') };
  getStorage()?.setSync?.(AGENT_MODELS_KEY, state.agentModels, true);
  renderAgentSettingsSection();
  refreshGlobalAiModelBadge();
}

function saveExecutionPrefs() {
  const storage = getStorage();
  storage?.setSync?.(EXECUTION_MODE_KEY, state.executionMode, true);
  storage?.setSync?.(ACTIVE_AGENT_PROVIDER_KEY, state.activeAgentProvider, true);
  storage?.setSync?.(ACTIVE_API_TEXT_PROVIDER_KEY, state.activeApiTextProvider, true);
  storage?.setSync?.(ACTIVE_API_IMAGE_PROVIDER_KEY, state.activeApiImageProvider, true);
  storage?.setSync?.(ACTIVE_AGENT_PROFILE_IDS_KEY, state.activeAgentProfileIds, true);
  storage?.setSync?.(AGENT_MODELS_KEY, state.agentModels || {}, true);
}

function normalizeAgentProfileSelectionMap(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(AGENT_PROVIDER_IDS.map(id => [id, typeof source[id] === 'string' ? source[id] : '']));
}

function getSavedAgentProfileIdMap() {
  const storage = getStorage();
  return normalizeAgentProfileSelectionMap(storage?.getSync?.(ACTIVE_AGENT_PROFILE_IDS_KEY, true));
}

function getActiveAgentProfileId(provider) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const currentMap = state.activeAgentProfileIds || {};
  const selectedId = (currentMap?.[normalizedProvider] || '').toString().trim();
  return selectedId;
}

function getAgentProfilesByProvider(provider) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const profiles = Array.isArray(state.agentStatus?.profiles) ? state.agentStatus.profiles : [];
  return profiles.filter((profile) => profile.provider === normalizedProvider);
}

function getProfileById(provider, profileId) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  if (!profileId) return null;
  // v3.8.768: an id main folded into another profile of the same account finds the listed one
  return findProfileByIdOrAlias(getAgentProfilesByProvider(normalizedProvider), profileId);
}

function getActiveAgentProfile(provider) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const selectedId = getActiveAgentProfileId(normalizedProvider);
  const selectedProfile = getProfileById(normalizedProvider, selectedId);
  const profiles = getAgentProfilesByProvider(normalizedProvider);
  // The user's own choice wins while it is not known to be dead; otherwise this PC's login comes first
  // (the same order main uses), then any ready profile. A stale empty isolated folder never wins by itself.
  const aliveChoice = selectedProfile && selectedProfile.status !== 'needs-login' ? selectedProfile : null;
  return aliveChoice
    || profiles.find((profile) => profile.useSystemHome && isAgentProfileReady(profile))
    || profiles.find(isAgentProfileReady)
    || selectedProfile
    || profiles.find((profile) => profile.useSystemHome)
    || profiles[0]
    || null;
}

function setActiveAgentProfile(provider, profileId) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const map = normalizeAgentProfileSelectionMap({
    ...state.activeAgentProfileIds,
    ...getSavedAgentProfileIdMap(),
  });
  const profile = getProfileById(normalizedProvider, profileId);
  if (profile) {
    map[normalizedProvider] = profile.id;
  } else if (profileId) {
    delete map[normalizedProvider];
  }
  state.activeAgentProfileIds = map;
  const storage = getStorage();
  storage?.setSync?.(ACTIVE_AGENT_PROFILE_IDS_KEY, map, true);
  // Only an explicit choice reaches here (a change of the account select, a new account, a login for a given id).
  // Main stores it as the preferred account; rendering and checks never do.
  if (profile) {
    try {
      Promise.resolve(getBridgeApi()?.selectAgentProfile?.({ id: profile.id, provider: normalizedProvider })).catch(() => {});
    } catch { /* the preference is a convenience, never a blocker */ }
  }
  return map[normalizedProvider] || '';
}

function getSelectedProfileByUi(provider) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const modalProfileId = $(AGENT_PROFILE_SELECT_ID)?.value?.trim() || '';
  const settingsProfileId = $(SETTINGS_PROFILE_SELECT_ID)?.value?.trim() || '';
  const selectedId = modalProfileId || settingsProfileId;
  return selectedId ? getProfileById(normalizedProvider, selectedId) : null;
}

function syncAgentProfileSelectValues(provider, profileId = '') {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const profile = getProfileById(normalizedProvider, profileId || getActiveAgentProfileId(normalizedProvider)) || null;
  if (!profile) return;

  const settingsSelect = $(SETTINGS_PROFILE_SELECT_ID);
  const modalSelect = $(AGENT_PROFILE_SELECT_ID);
  if (settingsSelect) {
    settingsSelect.value = profile.id;
  }
  if (modalSelect) {
    modalSelect.value = profile.id;
  }
  const commandEl = $('agentModeSettingsLoginCommand');
  if (commandEl && profile.loginCommand) {
    commandEl.value = profile.loginCommand;
  }
  const modalCommandEl = $(AGENT_LOGIN_COMMAND_ID);
  if (modalCommandEl && profile.loginCommand) {
    modalCommandEl.value = profile.loginCommand;
  }
}

function normalizeAgentImagePolicy(value) {
  const raw = String(value || '').toLowerCase().trim();
  if (raw === 'odd') return 'odd-only';
  if (raw === 'even') return 'even-only';
  return AGENT_IMAGE_POLICY_OPTIONS.some((option) => option.value === raw) ? raw : DEFAULT_AGENT_IMAGE_SETTINGS.policy;
}

function getAgentImagePolicyLabel(policy) {
  const normalized = normalizeAgentImagePolicy(policy);
  return AGENT_IMAGE_POLICY_OPTIONS.find((option) => option.value === normalized)?.label || '썸네일+소제목 전체';
}

function loadAgentImageSettings() {
  const storage = getStorage();
  const saved = storage?.getSync?.(AGENT_IMAGE_SETTINGS_KEY, true) || {};
  return {
    policy: normalizeAgentImagePolicy(saved.policy || saved.imagePolicy || saved.h2ImageMode),
    thumbnailTextMode: saved.thumbnailTextMode === 'none' ? 'none' : DEFAULT_AGENT_IMAGE_SETTINGS.thumbnailTextMode,
  };
}

function saveAgentImageSettings(next = {}) {
  const current = loadAgentImageSettings();
  const merged = {
    policy: normalizeAgentImagePolicy(next.policy || current.policy),
    thumbnailTextMode: next.thumbnailTextMode === 'none' ? 'none' : 'include',
  };
  getStorage()?.setSync?.(AGENT_IMAGE_SETTINGS_KEY, merged, true);
  return merged;
}

function toLegacyH2ImageMode(policy) {
  const normalized = normalizeAgentImagePolicy(policy);
  if (normalized === 'odd-only') return 'odd';
  if (normalized === 'even-only') return 'even';
  return normalized;
}

/** v3.8.759: 에이전트 패널에서 이미지 정책을 직접 고른 적이 있는가(기본값 'all' 과 구별) */
function hasExplicitAgentImagePolicy() {
  const saved = getStorage()?.getSync?.(AGENT_IMAGE_SETTINGS_KEY, true) || {};
  return !!(saved.policy || saved.imagePolicy || saved.h2ImageMode);
}

/** v3.8.759: 에이전트 패널에서 고른 값을 화면의 "이미지 배치 모드"에도 반영한다 — 두 곳이 어긋나지 않게 */
function syncMainImagePlacementSelect(policy) {
  const select = document.getElementById('h2ImageMode');
  const value = toLegacyH2ImageMode(policy);
  if (!select || select.value === value) return;
  if (!Array.from(select.options || []).some((option) => option.value === value)) return;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function getAgentImageSettingsMode() {
  const prefs = loadExecutionPrefs();
  const settings = loadAgentImageSettings();
  const isAgentMode = prefs.mode === 'agent';
  const provider = prefs.agentProvider;
  const agentUsesImageApi = isAgentMode && settings.policy !== 'none';
  return {
    executionMode: prefs.mode,
    provider,
    isAgentMode,
    codexImageManaged: false,
    agentUsesImageApi,
    claudeNeedsImageEngine: agentUsesImageApi,
    policy: settings.policy,
    imagePolicy: settings.policy,
    policyExplicit: hasExplicitAgentImagePolicy(),
    h2ImageMode: toLegacyH2ImageMode(settings.policy),
    thumbnailTextMode: settings.thumbnailTextMode,
    thumbnailTextIncluded: settings.thumbnailTextMode !== 'none',
    thumbnailIncludeText: settings.thumbnailTextMode !== 'none',
    h2TextIncluded: false,
  };
}

function normalizeAgentIntegrationPlatform(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  if (/blogger|blogspot|블로거|블로그스팟/.test(raw)) return 'blogger';
  if (/wordpress|워드프레스|\bwp\b/.test(raw)) return 'wordpress';
  if (/tistory|티스토리/.test(raw)) return 'tistory';
  return raw || 'blogger';
}

function readAgentStoredSettings() {
  try {
    const raw = localStorage.getItem('bloggerSettings');
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 🔑 v3.8.698 — **에이전트 모드도 `.env` 를 정본으로 본다.**
 *
 * 사장님: "❌ 다시 생성 실패: Request failed with status code 401"
 *
 * 그 401 의 원인은 localStorage 의 낡은 비밀번호였다(실측: .env 는 200, localStorage 는 401).
 * 일반 경로는 loadSettings 가 `.env` 를 덮어쓰게 고쳤는데, **에이전트 모드는 여기서
 * localStorage 를 직접 읽어** 그 수정이 닿지 않는다 — 이 저장소가 이미 아는 함정이다
 * ("에이전트 모드는 orchestration 을 안 탄다. 규칙 고쳐도 그쪽엔 안 걸린다").
 *
 * `.env` 는 대문자_스네이크로 오고 저장값은 카멜이라 **키가 달라 서로 덮이지 않는다.**
 * 그래서 카멜 별칭을 만들어 준다(settings.js 의 camelizeEnvKeys 와 같은 규칙).
 * 빈 값은 덮지 않는다 — 없는 것과 지운 것은 다르다.
 */
async function readAgentSettingsWithEnv() {
  const stored = readAgentStoredSettings();
  try {
    const res = await window.blogger?.getEnv?.();
    const env = (res && res.ok && res.data) ? res.data : {};
    const aliased = {};
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || value === null || String(value).trim() === '') continue;
      if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
      aliased[key.toLowerCase().replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())] = value;
    }
    // 플랫폼은 예전대로 저장값이 먼저다 — 배지로 고른 선택이 되돌아가면 안 된다
    const platform = stored.platform;
    const merged = { ...stored, ...env, ...aliased };
    if (platform) merged.platform = platform; else delete merged.platform;
    return merged;
  } catch {
    return stored;   // .env 를 못 읽어도 예전처럼 동작한다
  }
}

function readAgentSettingValue(id, settings = {}, aliases = []) {
  const fromUi = String($(id)?.value || '').trim();
  if (fromUi) return fromUi;
  for (const key of [id, ...aliases]) {
    const candidate = settings?.[key] ?? settings?.apiKeys?.[key];
    if (String(candidate || '').trim()) return String(candidate).trim();
  }
  return '';
}

async function getAgentPlatformConfig() {
  // v3.8.698: localStorage 만 보면 낡은 비밀번호로 401 이 난다 — .env 를 정본으로 함께 본다
  const settings = await readAgentSettingsWithEnv();
  const selected = document.querySelector('input[name="platform"]:checked')?.value
    || settings.platform
    || 'blogger';
  return {
    platform: normalizeAgentIntegrationPlatform(selected),
    blogId: readAgentSettingValue('blogId', settings, ['BLOG_ID', 'BLOGGER_ID']),
    googleClientId: readAgentSettingValue('googleClientId', settings, ['clientId', 'GOOGLE_CLIENT_ID', 'BLOGGER_CLIENT_ID']),
    googleClientSecret: readAgentSettingValue('googleClientSecret', settings, ['clientSecret', 'GOOGLE_CLIENT_SECRET', 'BLOGGER_CLIENT_SECRET']),
    wordpressSiteUrl: readAgentSettingValue('wordpressSiteUrl', settings, ['siteUrl', 'WP_URL', 'WORDPRESS_SITE_URL']),
    wordpressUsername: readAgentSettingValue('wordpressUsername', settings, ['username', 'WP_USERNAME', 'WORDPRESS_USERNAME']),
    wordpressPassword: readAgentSettingValue('wordpressPassword', settings, ['password', 'WP_JWT_TOKEN', 'WORDPRESS_PASSWORD']),
    tistoryBlogName: readAgentSettingValue('tistoryBlogName', settings, ['TISTORY_BLOG_NAME', 'tistoryBlogUrl', 'blogUrl']),
  };
}

function normalizeAgentImageEngine(value = '') {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return 'nanobanana2';
  return raw;
}

function getAgentImageEnginesForReadiness(options = {}) {
  const mode = getAgentImageSettingsMode();
  if (mode.isAgentMode && mode.provider === 'muse-code') {
    if (Array.isArray(options.imageEngines)) return options.imageEngines.some(v => !['custom','none','skip'].includes(v)) ? ['muse-code-image'] : [];
    return mode.imagePolicy === 'none' ? [] : ['muse-code-image'];
  }
  const configured = Array.isArray(options.imageEngines) ? options.imageEngines : null;
  if (configured) {
    return [...new Set(configured.map(normalizeAgentImageEngine).filter(Boolean))];
  }

  const imageMode = getAgentImageSettingsMode();
  if (!imageMode.isAgentMode || imageMode.imagePolicy === 'none') return [];
  const thumbnail = normalizeAgentImageEngine(
    $('thumbnailType')?.value || $('scheduleThumbnailMode')?.value || 'nanobanana2',
  );
  const h2Source = normalizeAgentImageEngine(
    $('h2ImageSource')?.value
      || document.querySelector('input[name="h2ImageSource"]:checked')?.value
      || thumbnail,
  );
  const engines = [thumbnail];
  if (imageMode.imagePolicy !== 'thumbnail-only') engines.push(h2Source);
  return [...new Set(engines)];
}

function getAgentImageEngineMeta(engine = '') {
  const normalized = normalizeAgentImageEngine(engine);
  if (/^dropshot/.test(normalized)) return { kind: 'dropshot', label: 'Dropshot 이미지', action: 'dropshot-login' };
  if (normalized === 'muse-code-image') return { kind:'muse-code', label:'Muse Code 구독 이미지', action:'muse-code-login' };
  if (normalized === 'muse-image') return { kind: 'muse', label: 'Muse 이미지', action: 'muse-login' };
  if (normalized === 'genspark-image') return { kind: 'genspark', label: '젠스파크 이미지', action: 'genspark-login' };
  if (normalized === 'codex-image') return { kind: 'codex-image', label: 'Codex 구독 이미지', action: 'agent-login' };
  if (normalized === 'flow' || normalized === 'imagefx') return { kind: 'flow', label: 'Flow 이미지', action: 'flow-login' };
  if (/^gptimage|^dall[\-e]/.test(normalized)) return { kind: 'api', label: 'OpenAI 이미지 API', keyId: 'openaiKey', action: 'image-api' };
  if (/^nanobanana|^gemini/.test(normalized)) return { kind: 'api', label: 'Gemini 이미지 API', keyId: 'geminiKey', action: 'image-api' };
  if (normalized === 'prodia') return { kind: 'api', label: 'Prodia 이미지 API', keyId: 'prodiaApiKey', action: 'image-api' };
  if (normalized === 'deepinfra') return { kind: 'api', label: 'DeepInfra 이미지 API', keyId: 'deepInfraApiKey', action: 'image-api' };
  if (normalized === 'leonardo') return { kind: 'api', label: 'Leonardo 이미지 API', keyId: 'leonardoKey', action: 'image-api' };
  if (normalized === 'stability') return { kind: 'api', label: 'Stability 이미지 API', keyId: 'stabilityApiKey', action: 'image-api' };
  if (/^(none|custom|crawled|folder|local|manual)$/.test(normalized)) return { kind: 'local', label: '로컬/수집 이미지', action: '' };
  return { kind: 'unknown', label: `${engine || '선택한'} 이미지 엔진`, action: 'image-settings' };
}

// v3.8.698: API 키도 .env 를 정본으로 본다 — 자격증명과 같은 이유다(낡은 값이 이기면 안 된다)
async function readAgentImageApiKey(keyId = '') {
  const aliases = {
    openaiKey: ['openaiApiKey', 'OPENAI_API_KEY'],
    geminiKey: ['geminiApiKey', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    prodiaApiKey: ['prodiaKey', 'PRODIA_API_KEY'],
    deepInfraApiKey: ['deepinfraKey', 'DEEPINFRA_API_KEY'],
    leonardoKey: ['leonardoApiKey', 'LEONARDO_API_KEY'],
    stabilityApiKey: ['stabilityKey', 'STABILITY_API_KEY'],
  };
  const settings = await readAgentSettingsWithEnv();
  return readAgentSettingValue(keyId, settings, [keyId === 'openaiKey' ? 'openaiKeyHidden' : '', ...(aliases[keyId] || [])].filter(Boolean));
}

function createAgentReadinessCheck(id, label, ready, detail, action = '', extra = {}) {
  return { id, label, ready: ready === true, detail: String(detail || ''), action, ...extra };
}

async function verifyAgentImageIntegration(engine) {
  const normalized = normalizeAgentImageEngine(engine);
  const meta = getAgentImageEngineMeta(normalized);
  const bridge = getBridgeApi();

  if (meta.kind === 'local') {
    return createAgentReadinessCheck(`image:${normalized}`, meta.label, true, '별도 로그인이나 API 키가 필요하지 않은 이미지 소스입니다.');
  }
  if (meta.kind === 'dropshot') {
    try {
      const result = typeof window.verifyDropshotGenerationReady === 'function'
        ? await window.verifyDropshotGenerationReady({ force: true })
        : await bridge?.invoke?.('dropshot:verify-ready', { force: true });
      return createAgentReadinessCheck(
        `image:${normalized}`,
        meta.label,
        result?.ready === true,
        result?.ready
          ? (result?.message || '로그인과 실제 이미지 생성 버튼을 확인했습니다.')
          : (result?.message || 'Dropshot 로그인 또는 생성 연동이 필요합니다.'),
        result?.ready ? '' : meta.action,
      );
    } catch (error) {
      return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, `확인 실패: ${error?.message || error}`, meta.action);
    }
  }
  if (meta.kind === 'muse-code') {
    const result = await bridge?.invoke?.('muse-code:check');
    return createAgentReadinessCheck('image:muse-code-image', meta.label, !!result?.ready, result?.message || 'Muse Code 연결 확인 실패', result?.ready ? '' : meta.action);
  }
  if (meta.kind === 'muse') {
    try {
      const result = await bridge?.invoke?.('muse:check-login');
      return createAgentReadinessCheck(`image:${normalized}`, meta.label, result?.loggedIn === true && result?.imageReady === true,
        result?.imageReady ? 'Muse Image API 접근 권한을 확인했습니다.' : (result?.error || 'Muse Image API 키와 접근 권한을 확인해 주세요.'), result?.imageReady ? '' : meta.action);
    } catch (error) { return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, '뮤즈 연결 확인 실패', meta.action); }
  }
  if (meta.kind === 'genspark') {
    // Genspark has no API key: the gate checks the saved browser session (same check as the settings [상태 확인] button).
    try {
      const result = await bridge?.invoke?.('genspark:check-login');
      const ready = result?.loggedIn === true;
      return createAgentReadinessCheck(
        `image:${normalized}`,
        meta.label,
        ready,
        ready
          ? `젠스파크 로그인 세션을 확인했습니다.${result?.email ? ` (${result.email})` : ''}`
          : (result?.error || '젠스파크 로그인이 필요합니다. 이미지 엔진 옆 [젠스파크 로그인]을 눌러 주세요.'),
        ready ? '' : meta.action,
      );
    } catch (error) {
      return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, `확인 실패: ${error?.message || error}`, meta.action);
    }
  }
  if (meta.kind === 'codex-image') {
    // v3.8.768: 설치·로그인·구독 상태를 메인이 본다. 실패하면 다른 이미지 엔진으로 바꾸지 않고 이 항목이 빨갛게 남는다.
    try {
      const result = await bridge?.invoke?.('codex-image:check-ready');
      return createAgentReadinessCheck(
        `image:${normalized}`,
        meta.label,
        result?.ready === true,
        result?.ready ? (result?.message || 'Codex 설치와 ChatGPT 구독 로그인을 확인했습니다.') : (result?.message || 'Codex 구독 이미지는 Codex 연결이 필요합니다.'),
        result?.ready ? '' : meta.action,
      );
    } catch (error) {
      return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, `확인 실패: ${error?.message || error}`, meta.action);
    }
  }
  if (meta.kind === 'flow') {
    try {
      const result = await bridge?.invoke?.('flow:check-login');
      const ready = result?.loggedIn === true;
      return createAgentReadinessCheck(
        `image:${normalized}`,
        meta.label,
        ready,
        ready
          ? 'Google 로그인 세션을 확인했습니다. Flow 무료 사용은 Google AI Plus/Pro 구독 계정 기준입니다.'
          : (result?.message || 'Flow용 Google 로그인이 필요합니다.'),
        ready ? '' : meta.action,
      );
    } catch (error) {
      return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, `확인 실패: ${error?.message || error}`, meta.action);
    }
  }
  if (meta.kind === 'api') {
    const hasKey = !!(await readAgentImageApiKey(meta.keyId));
    return createAgentReadinessCheck(
      `image:${normalized}`,
      meta.label,
      hasKey,
      hasKey
        ? 'API 키 입력을 확인했습니다. 실제 잔액과 권한은 제공사 응답 기준입니다.'
        : '이미지 생성용 API 키가 입력되지 않았습니다.',
      hasKey ? '' : meta.action,
      { keyId: meta.keyId },
    );
  }
  return createAgentReadinessCheck(`image:${normalized}`, meta.label, false, '이 이미지 엔진의 연동 방식을 확인하지 못했습니다. 이미지 설정을 확인해주세요.', meta.action);
}

// v3.8.698: 기본값이 Promise 가 되면 안 된다 — 안 넘겼을 때만 여기서 기다린다
async function verifyAgentPlatformIntegration(platform, config = null) {
  if (!config) config = await getAgentPlatformConfig();
  const normalized = normalizeAgentIntegrationPlatform(platform);
  const bridge = getBridgeApi();
  if (normalized === 'blogger') {
    const configured = !!(config.blogId && config.googleClientId && config.googleClientSecret);
    if (!configured) {
      return createAgentReadinessCheck('platform:blogger', 'Blogspot 발행', false, 'Blog ID와 Google OAuth Client ID/Secret을 먼저 입력해주세요.', 'platform-settings');
    }
    try {
      const result = typeof bridge?.checkBloggerAuthStatus === 'function'
        ? await bridge.checkBloggerAuthStatus()
        : await bridge?.invoke?.('blogger-check-auth-status');
      const ready = result?.authenticated === true;
      return createAgentReadinessCheck(
        'platform:blogger',
        'Blogspot 발행',
        ready,
        ready ? 'Blogger OAuth 토큰을 확인했습니다.' : (result?.error || 'Blogger OAuth 로그인이 필요합니다.'),
        ready ? '' : 'blogger-auth',
      );
    } catch (error) {
      return createAgentReadinessCheck('platform:blogger', 'Blogspot 발행', false, `인증 확인 실패: ${error?.message || error}`, 'blogger-auth');
    }
  }
  if (normalized === 'wordpress') {
    const configured = !!(config.wordpressSiteUrl && config.wordpressUsername && config.wordpressPassword);
    if (!configured) {
      return createAgentReadinessCheck('platform:wordpress', 'WordPress 발행', false, '사이트 URL, 사용자명, 애플리케이션 비밀번호를 먼저 입력해주세요.', 'wordpress-settings');
    }
    try {
      const result = typeof bridge?.testWordPressConnection === 'function'
        ? await bridge.testWordPressConnection({ siteUrl: config.wordpressSiteUrl, username: config.wordpressUsername, password: config.wordpressPassword })
        : await bridge?.invoke?.('test-wordpress-connection', { siteUrl: config.wordpressSiteUrl, username: config.wordpressUsername, password: config.wordpressPassword });
      const ready = result?.connected === true;
      return createAgentReadinessCheck(
        'platform:wordpress',
        'WordPress 발행',
        ready,
        ready ? (result?.message || 'WordPress REST API 연결을 확인했습니다.') : (result?.error || result?.message || 'WordPress REST API 연결을 확인하지 못했습니다.'),
        ready ? '' : 'wordpress-settings',
      );
    } catch (error) {
      return createAgentReadinessCheck('platform:wordpress', 'WordPress 발행', false, `연결 확인 실패: ${error?.message || error}`, 'wordpress-settings');
    }
  }
  if (normalized === 'tistory') {
    if (!config.tistoryBlogName) {
      return createAgentReadinessCheck('platform:tistory', 'Tistory 발행', false, '티스토리 블로그명 또는 주소를 먼저 입력해주세요.', 'platform-settings');
    }
    try {
      const result = typeof bridge?.checkTistorySession === 'function'
        ? await bridge.checkTistorySession({ tistoryBlogName: config.tistoryBlogName })
        : await bridge?.invoke?.('tistory-check-session', { tistoryBlogName: config.tistoryBlogName });
      const ready = result?.authenticated === true;
      return createAgentReadinessCheck(
        'platform:tistory',
        'Tistory 발행',
        ready,
        ready ? (result?.blogUrl || '티스토리 글쓰기 세션을 확인했습니다.') : (result?.error || '티스토리 로그인이 필요합니다.'),
        ready ? '' : 'tistory-login',
      );
    } catch (error) {
      return createAgentReadinessCheck('platform:tistory', 'Tistory 발행', false, `세션 확인 실패: ${error?.message || error}`, 'tistory-login');
    }
  }
  return createAgentReadinessCheck(`platform:${normalized}`, '발행 플랫폼', false, `지원하지 않는 플랫폼 설정입니다: ${platform}`, 'platform-settings');
}

async function verifyAgentExecutionReadiness(options = {}) {
  loadExecutionPrefs();
  if (state.executionMode !== 'agent') {
    return { ok: true, ready: true, skipped: true, checks: [] };
  }

  state.executionReadinessPending = true;
  renderAgentExecutionReadiness();
  const provider = normalizeAgentProviderId(state.activeAgentProvider);
  const label = agentProviderLabel(provider);
  const checks = [];
  try {
    const login = options.agentResult || await verifyActiveAgentLogin({ showStatus: false });
    checks.push(createAgentReadinessCheck(
      'agent',
      `${label} Agent`,
      login?.ready === true,
      login?.ready ? (login?.message || 'CLI 로그인 세션을 확인했습니다.') : (login?.message || login?.error || 'Agent 로그인이 필요합니다.'),
      login?.ready ? '' : (login?.delayed ? 'agent-recheck' : 'agent-login'),
      { delayed: login?.delayed === true },
    ));

    const engines = getAgentImageEnginesForReadiness(options);
    if (engines.length === 0) {
      checks.push(createAgentReadinessCheck('images:none', '이미지 생성', true, '이미지 생성 없음 또는 로컬 이미지 설정이라 별도 이미지 연동이 필요하지 않습니다.'));
    } else {
      for (const engine of engines) {
        checks.push(await verifyAgentImageIntegration(engine));
      }
    }

    // v3.8.769: 다중계정은 계정마다 자격 증명이 달라 화면의 단일 플랫폼 설정으로 확인하지 않는다(메인이 계정별로 검증한다)
    if (options.skipPlatforms !== true) {
      const config = await getAgentPlatformConfig();
      const requestedPlatforms = Array.isArray(options.platforms) && options.platforms.length
        ? options.platforms
        : [config.platform];
      for (const platform of [...new Set(requestedPlatforms.map(normalizeAgentIntegrationPlatform))]) {
        checks.push(await verifyAgentPlatformIntegration(platform, config));
      }
    }

    const ready = checks.every((check) => check.ready === true);
    const result = {
      ok: ready,
      ready,
      provider,
      checks,
      checkedAt: Date.now(),
      message: ready
        ? 'Agent, 이미지 엔진, 발행 플랫폼의 실행 준비를 확인했습니다.'
        : '실행 준비가 완료되지 않았습니다. 빨간 항목의 바로 연동하기를 진행해주세요.',
    };
    state.executionReadiness = result;
    if (options.showStatus !== false) {
      setSettingsStatus(result.message, ready ? 'success' : 'error');
      addLog(result.message, ready ? 'success' : 'warning');
    }
    return result;
  } catch (error) {
    const result = {
      ok: false,
      ready: false,
      provider,
      checks: [createAgentReadinessCheck('system', '실행 준비 확인', false, `확인 실패: ${error?.message || error}`, 'agent-login')],
      checkedAt: Date.now(),
      message: `실행 준비 확인 실패: ${error?.message || error}`,
    };
    state.executionReadiness = result;
    if (options.showStatus !== false) setSettingsStatus(result.message, 'error');
    return result;
  } finally {
    state.executionReadinessPending = false;
    renderAgentExecutionReadiness();
  }
}

function refreshGlobalAiModelBadge() {
  try {
    window.updateAiModelStatus?.();
  } catch {
    // badge update is non-critical
  }
  try {
    window.applyAgentImageSettingsVisibility?.();
  } catch {
    // image setting visibility is non-critical
  }
}

function hasInputValue(id) {
  const el = $(id);
  return !!String(el?.value || '').trim();
}

function isApiProviderReady(provider) {
  return (provider.keyIds || []).some((id) => hasInputValue(id));
}

function getProviderProfile(provider) {
  return getActiveAgentProfile(provider);
}

function isAgentProfileReady(profile) {
  return profile?.status === 'ready';
}

// v3.8.86: 로그인 완료 시 어느 계정인지 헷갈리지 않도록 이메일·OAuth 제공자 표시.
function formatAgentLoginIdentity(profile) {
  const id = profile?.loginIdentity;
  if (!id || !id.email) return '';
  const provider = id.provider ? ` · ${id.provider}` : '';
  return ` (${id.email}${provider})`;
}

function getProviderLoginLabel(provider, profile = getProviderProfile(provider)) {
  if (isAgentProfileReady(profile)) return `로그인 완료${formatAgentLoginIdentity(profile)}`;
  // v3.8.766: 서버가 거절한 로그인은 인증 파일이 남아 있어도 "다시 로그인 필요"
  if (profile?.authRejected) return '다시 로그인 필요';
  if (profile) return '로그인 대기';
  return '로그인 필요';
}

// v3.8.768: dropdown entry text, named after the real account e-mail ("이 PC 로그인 · me@gmail.com").
// Main builds the name; an older reply without it falls back to the e-mail, then to the stored label.
function buildAgentSelectLabel(profile) {
  return agentSelectLabel(profile);
}

function getLocalAgentHistory(provider) {
  const summary = getUsageSummary(provider);
  const jobs = Array.isArray(summary.usageState?.jobs)
    ? summary.usageState.jobs.filter((job) => job.provider === provider)
    : [];
  const measuredJobs = jobs.filter((job) => job.usage?.measured);
  const totals = measuredJobs.reduce((acc, job) => {
    const usage = job.usage || {};
    acc.input += Number(usage.input_tokens || usage.usage?.input_tokens || 0);
    acc.output += Number(usage.output_tokens || usage.usage?.output_tokens || 0);
    acc.cost += Number(usage.total_cost_usd || 0);
    return acc;
  }, { input: 0, output: 0, cost: 0 });
  return {
    runs: summary.used,
    windowText: `${summary.settings.resetHours}시간 창 내 앱 실행 기록`,
    nextResetText: formatRemainingTime(summary.nextResetAt - Date.now()),
    measuredJobs: measuredJobs.length,
    inputTokens: totals.input,
    outputTokens: totals.output,
    costUsd: totals.cost,
  };
}

function loadUsageSettings() {
  const storage = getStorage();
  const saved = storage?.getSync?.(USAGE_SETTINGS_KEY, true) || {};
  const resetHours = Math.max(1, Math.min(24, Number(saved.resetHours || USAGE_WINDOW_DEFAULT_HOURS)));
  return {
    resetHours,
    limits: {
      codex: Math.max(1, Number(saved?.limits?.codex || DEFAULT_USAGE_LIMITS.codex)),
      claude: Math.max(1, Number(saved?.limits?.claude || DEFAULT_USAGE_LIMITS.claude)),
    },
  };
}

function saveUsageSettings(settings) {
  const storage = getStorage();
  storage?.setSync?.(USAGE_SETTINGS_KEY, settings, true);
}

function createFreshUsageState(now = Date.now()) {
  return {
    windowStartedAt: now,
    used: Object.fromEntries(AGENT_PROVIDER_IDS.map(id => [id, 0])),
    jobs: [],
  };
}

function getUsageWindowMs(settings = loadUsageSettings()) {
  return Math.max(1, Number(settings.resetHours || USAGE_WINDOW_DEFAULT_HOURS)) * 60 * 60 * 1000;
}

function normalizeUsageState(raw, settings = loadUsageSettings()) {
  const now = Date.now();
  const windowMs = getUsageWindowMs(settings);
  const startedAt = Number(raw?.windowStartedAt || 0);
  if (!startedAt || (now - startedAt) >= windowMs) {
    return createFreshUsageState(now);
  }

  return {
    windowStartedAt: startedAt,
    used: Object.fromEntries(AGENT_PROVIDER_IDS.map(id => [id, Math.max(0, Number(raw?.used?.[id]) || 0)])),
    jobs: Array.isArray(raw?.jobs) ? raw.jobs.slice(-80) : [],
  };
}

function loadUsageState(settings = loadUsageSettings()) {
  const storage = getStorage();
  const raw = storage?.getSync?.(USAGE_STATE_KEY, true);
  const normalized = normalizeUsageState(raw, settings);
  if (normalized !== raw) {
    storage?.setSync?.(USAGE_STATE_KEY, normalized, true);
  }
  return normalized;
}

function saveUsageState(usageState) {
  getStorage()?.setSync?.(USAGE_STATE_KEY, usageState, true);
}

function getUsageSummary(provider = 'codex') {
  const settings = loadUsageSettings();
  const usageState = loadUsageState(settings);
  const key = normalizeAgentProviderId(provider);
  const limit = DEFAULT_USAGE_LIMITS[key] == null ? null : Math.max(1, Number(settings.limits[key] || DEFAULT_USAGE_LIMITS[key]));
  const used = Math.max(0, Number(usageState.used[key] || 0));
  const remaining = limit == null ? null : Math.max(0, limit - used);
  const nextResetAt = usageState.windowStartedAt + getUsageWindowMs(settings);
  return { settings, usageState, provider: key, limit, used, remaining, nextResetAt };
}

function recordAgentUsage(provider, jobId = '', usage = null) {
  const settings = loadUsageSettings();
  const usageState = loadUsageState(settings);
  const key = normalizeAgentProviderId(provider);
  usageState.used[key] = Math.max(0, Number(usageState.used[key] || 0)) + 1;
  usageState.jobs = [
    ...(Array.isArray(usageState.jobs) ? usageState.jobs : []),
    { provider: key, jobId, at: Date.now(), usage },
  ].slice(-80);
  saveUsageState(usageState);
  renderUsagePanels();
}

function resetAgentUsageWindow() {
  saveUsageState(createFreshUsageState());
  renderUsagePanels();
}

function formatRemainingTime(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}시간 ${minutes}분`;
  if (minutes > 0) return `${minutes}분 ${seconds}초`;
  return `${seconds}초`;
}

function usagePercent(summary) {
  return Math.max(0, Math.min(100, Math.round((summary.used / Math.max(1, summary.limit)) * 100)));
}

async function loadAgentModeStatus(force = false) {
  if (!force && state.agentStatus) return state.agentStatus;

  const api = getBridgeApi();
  try {
    let result = null;
    if (typeof api?.getAgentModeStatus === 'function') {
      result = await api.getAgentModeStatus();
    } else if (typeof api?.invoke === 'function') {
      result = await api.invoke('agent-mode:get-status');
    }

    state.agentStatus = result?.ok
      ? result
      : {
          ok: false,
          allowed: false,
          mode: 'api-key',
          currentName: '확인 실패',
          requiredName: '스탠다드 (3개월)',
          message: result?.error || 'Agent Mode 상태를 확인하지 못했습니다.',
        };

    // The engine the user chose stays chosen. A CLI that is missing or slow is reported on its card;
    // it is never swapped for another engine behind the user's back (no automatic fallback).
  } catch (error) {
    state.agentStatus = {
      ok: false,
      allowed: false,
      mode: 'api-key',
      currentName: '확인 실패',
      requiredName: '스탠다드 (3개월)',
      message: error?.message || 'Agent Mode 상태를 확인하지 못했습니다.',
    };
  }

  // The same answer as the one already on screen redraws nothing (it is asked for after almost every click).
  const signature = agentStatusSignature(state.agentStatus);
  if (signature === state.agentStatusSignature) return state.agentStatus;
  state.agentStatusSignature = signature;

  renderEntryStatus();
  renderAgentStatusPanel();
  renderAgentSettingsSection();
  return state.agentStatus;
}

function renderEntryStatus() {
  const statusEl = $(ENTRY_STATUS_ID);
  const button = $('openCodexWorkshopBtn');
  const status = state.agentStatus;
  if (!statusEl || !button) return;

  const prefs = loadExecutionPrefs();
  if (prefs.mode === 'api') {
    statusEl.className = 'codex-workshop-status is-muted';
    statusEl.textContent = '현재 API 키 모드입니다. Agent 작업실은 비활성화되어 있습니다.';
    button.textContent = '설정에서 Agent 선택';
    button.disabled = true;
    return;
  }

  if (!status) {
    statusEl.className = 'codex-workshop-status is-muted';
    statusEl.textContent = '라이선스 상태 확인 중...';
    button.textContent = '상태 확인 중';
    button.disabled = true;
    return;
  }

  if (isMaxAgentAllowed(status)) {
    const provider = normalizeAgentProviderId(prefs.agentProvider);
    const profile = getProviderProfile(provider);
    const ready = isAgentProfileReady(profile);
    statusEl.className = `codex-workshop-status ${ready ? 'is-ready' : 'is-muted'}`;
    statusEl.textContent = `${agentProviderLabel(provider)} Agent 모드 · ${ready ? '로그인 완료' : getProviderLoginLabel(provider, profile)} · ${status.currentName || '3개월 이상'}`;
    button.textContent = ready ? `${agentProviderLabel(provider)} 작업실 열기` : 'Agent 로그인 필요';
    button.disabled = false;
    return;
  }

  /**
   * v3.8.714 — 아직 확인 못 한 것과 등급이 모자란 것은 다른 일이다.
   * 무제한(영구) 사용자에게 "3개월부터" 라고 하면 앱이 라이선스를 못 읽은 것처럼 보인다.
   */
  statusEl.className = 'codex-workshop-status is-locked';
  statusEl.textContent = (!status || status.ok !== true)
    ? '라이선스 확인 중… 잠시 뒤 다시 눌러 주세요'
    : `API 키 모드 · Agent 모드는 ${status.requiredName || '스탠다드'}부터 (현재 ${status.currentName || '확인 안 됨'})`;
  button.textContent = 'Max 안내 보기';
  button.disabled = true;
}

function getToolInstalledLabel(tool) {
  if (!tool) return '확인 전';
  if (!tool.installed) return '미감지';
  if (tool.usable === false) return tool.delayed ? '확인 지연' : '실행 권한 확인 필요';
  return '설치됨';
}

function renderUsageCard(provider) {
  const summary = getUsageSummary(provider);
  const label = agentProviderLabel(provider);
  if (summary.limit == null) return '';
  const percent = usagePercent(summary);
  const nextResetText = formatRemainingTime(summary.nextResetAt - Date.now());
  return `
    <div style="background: rgba(2,6,23,0.35); border: 1px solid rgba(148,163,184,0.18); border-radius: 14px; padding: 14px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
        <strong style="color:#f8fafc;font-size:14px;">${label}</strong>
        <span style="font-size:12px;font-weight:900;color:${summary.remaining > 0 ? '#86efac' : '#fecaca'};">${summary.remaining}/${summary.limit} 남음</span>
      </div>
      <div style="height:8px;background:rgba(15,23,42,0.8);border-radius:999px;overflow:hidden;">
        <div style="width:${percent}%;height:100%;background:${summary.remaining > 0 ? 'linear-gradient(90deg,#22c55e,#38bdf8)' : 'linear-gradient(90deg,#f97316,#ef4444)'};"></div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px;color:rgba(226,232,240,0.68);font-size:11px;">
        <span>사용 ${summary.used}회</span>
        <span>리셋 ${nextResetText}</span>
      </div>
    </div>
  `;
}

function renderUsagePanels() {
  renderApiProviderCards();
  renderAgentProviderPanel();
}

/**
 * v3.8.722 — 같은 내용을 다시 그리지 않는다.
 * innerHTML 을 새로 쓰면 그 안의 노드가 전부 버려지고 다시 만들어진다 —
 * 내용이 같으면 화면은 그대로인데 비용만 나간다.
 */
function writeIfChanged(el, html) {
  if (!el || el.__bgptLastHtml === html) return false;
  el.__bgptLastHtml = html;
  el.innerHTML = html;
  return true;
}

function saveUsageSettingsFromInputs() {
  const settings = {
    resetHours: Math.max(1, Math.min(24, Number($('agentUsageResetHours')?.value || USAGE_WINDOW_DEFAULT_HOURS))),
    limits: {
      codex: Math.max(1, Number($('agentUsageLimitCodex')?.value || DEFAULT_USAGE_LIMITS.codex)),
      claude: Math.max(1, Number($('agentUsageLimitClaude')?.value || DEFAULT_USAGE_LIMITS.claude)),
    },
  };
  saveUsageSettings(settings);
  loadUsageState(settings);
  renderUsagePanels();
  addLog('Max Agent 사용량 설정을 저장했습니다.', 'success');
}

/**
 * ⚡ v3.8.722 — **안 보이는 화면을 1초마다 다시 그리던 것을 멈춘다.**
 *
 * 사장님: "앱이 전체적으로 렉도 좀 있고 무거워진 느낌인데..."
 *
 * 예전 코드는 앱이 켜지는 순간(initCodexWorkshop) 1초 간격 타이머를 걸고
 * `renderUsagePanels()` 로 패널 두 개의 **innerHTML 을 통째로 다시 만들었다.**
 * 멈추는 코드는 어디에도 없었다 — 환경설정을 한 번도 안 열어도 앱이 켜져 있는 내내
 * 초당 한 번씩 DOM 을 갈아엎었다. 그게 전반적인 렉의 정체다.
 *
 * 게다가 이 패널에는 **초 단위로 변하는 값이 없다**(사용량 창은 시간 단위다).
 * 1초는 처음부터 과했다.
 *
 * 이제 세 가지를 지킨다:
 *   ① 화면에 안 보이면 아예 그리지 않는다
 *   ② 그려야 할 내용이 지난번과 같으면 DOM 을 건드리지 않는다 (renderUsagePanels 안에서)
 *   ③ 주기를 5초로 — 시간 단위 표시에는 충분하다
 */
const USAGE_TIMER_INTERVAL_MS = 5000;

function usagePanelsVisible() {
  const target = $('apiProviderCards') || $('agentProviderDetail');
  // offsetParent 가 null 이면 화면에 그려지지 않는 상태다 (display:none 포함)
  return !!target && target.offsetParent !== null;
}

/** Everything the two usage panels draw from the clock and the key fields; the tick redraws only when it changes. */
function usageSignature() {
  const parts = [state.activeAgentProvider, state.activeApiTextProvider, state.activeApiImageProvider];
  for (const id of AGENT_PROVIDER_IDS) {
    try {
      const summary = getUsageSummary(id);
      parts.push(`${id}:${summary.used}:${summary.limit}:${summary.remaining}:${formatRemainingTime(summary.nextResetAt - Date.now())}`);
    } catch {
      parts.push(`${id}:?`);
    }
  }
  const text = API_TEXT_PROVIDERS.find((item) => item.id === state.activeApiTextProvider) || API_TEXT_PROVIDERS[0];
  const image = API_IMAGE_PROVIDERS.find((item) => item.id === state.activeApiImageProvider) || API_IMAGE_PROVIDERS[0];
  parts.push(isApiProviderReady(text) ? 'T1' : 'T0', isApiProviderReady(image) ? 'I1' : 'I0');
  return parts.join('|');
}

function startUsageTimer() {
  if (state.usageTimer) return;
  state.usageTimer = setInterval(() => {
    if (!usagePanelsVisible()) return;
    const signature = usageSignature();
    if (signature === state.usageSignature) return;
    state.usageSignature = signature;
    renderUsagePanels();
  }, USAGE_TIMER_INTERVAL_MS);
}

function setSettingsStatus(message = '', type = 'info') {
  const el = $('agentModeSettingsStatus');
  if (!el) return;
  el.style.display = message ? 'block' : 'none';
  el.style.borderColor = type === 'error' ? 'rgba(248, 113, 113, 0.35)' : type === 'success' ? 'rgba(52, 211, 153, 0.35)' : 'rgba(59, 130, 246, 0.22)';
  el.style.background = type === 'error' ? 'rgba(127, 29, 29, 0.18)' : type === 'success' ? 'rgba(6, 78, 59, 0.2)' : 'rgba(59, 130, 246, 0.09)';
  el.style.color = type === 'error' ? '#fecaca' : type === 'success' ? '#bbf7d0' : 'rgba(191, 219, 254, 0.92)';
  el.textContent = message;
}

function ensureAgentInstallModal() {
  let modal = $(INSTALL_MODAL_ID);
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = INSTALL_MODAL_ID;
  modal.className = 'agent-install-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="agent-install-shell">
      <div class="agent-install-head">
        <div>
          <strong id="agentInstallTitle">Agent 설치</strong>
          <span id="agentInstallSubtitle">설치 명령을 실행하고 결과를 확인합니다.</span>
        </div>
      </div>
      <div class="agent-install-body">
        <div id="agentInstallStatus" class="agent-install-status">
          <span class="agent-install-spinner"></span>
          <span id="agentInstallStatusText">준비 중입니다.</span>
        </div>
        <pre id="agentInstallOutput" class="agent-install-output">설치 로그가 여기에 표시됩니다.</pre>
        <div class="agent-install-actions">
          <button type="button" id="agentInstallCloseBtn">닫기</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  $('agentInstallCloseBtn')?.addEventListener('click', () => {
    if (state.installRunning) {
      setSettingsStatus('설치가 아직 진행 중입니다. 잠시만 기다려주세요.');
      return;
    }
    modal.classList.remove('is-open');
  });
  return modal;
}

function updateAgentInstallModal({ label = 'Agent', status = '설치 준비 중입니다.', output = '', type = 'info', verb = '설치' } = {}) {
  ensureAgentInstallModal();
  const title = $('agentInstallTitle');
  const subtitle = $('agentInstallSubtitle');
  const statusBox = $('agentInstallStatus');
  const statusText = $('agentInstallStatusText');
  const outputEl = $('agentInstallOutput');

  if (title) title.textContent = `${label} ${verb}`;
  if (subtitle) subtitle.textContent = type === 'success'
    ? `${verb}가 끝났습니다. 상태를 다시 확인합니다.`
    : type === 'error'
      ? `${verb} 중 문제가 발생했습니다.`
      : `${verb}가 진행 중입니다. 창을 닫지 말고 기다려주세요.`;
  if (statusBox) statusBox.className = `agent-install-status ${type === 'success' ? 'is-success' : type === 'error' ? 'is-error' : ''}`;
  if (statusText) statusText.textContent = status;
  if (outputEl) outputEl.textContent = output || '설치 로그를 기다리는 중입니다...';
}

function openAgentInstallModal(label, verb = '설치') {
  const modal = ensureAgentInstallModal();
  updateAgentInstallModal({ label, verb, status: `${label} ${verb}를 시작합니다.`, output: `${verb} 명령 준비 중...`, type: 'info' });
  modal.classList.add('is-open');
}

function renderSettingsProfileSelect() {
  const select = $('agentModeSettingsProfileSelect');
  const commandEl = $('agentModeSettingsLoginCommand');
  if (!select) return;

  const profiles = Array.isArray(state.agentStatus?.profiles) ? state.agentStatus.profiles : [];
  const providerProfiles = profiles.filter((profile) => profile.provider === state.activeAgentProvider);
  const previous = (select.value || '').trim();

  if (!providerProfiles.length) {
    writeIfChanged(select, '<option value="">계정 준비 중</option>');
    select.disabled = true;
    if (commandEl) commandEl.value = '';
    return;
  }

  select.disabled = false;
  writeIfChanged(select, providerProfiles
    .map((profile) => {
      // v3.8.274: 이메일만 표시 (사용자 헷갈림 방지)
      const label = buildAgentSelectLabel(profile);
      return `<option value="${escapeHtml(profile.id)}">${escapeHtml(label)}</option>`;
    })
    .join(''));

  const activeProfile = getActiveAgentProfile(state.activeAgentProvider);
  const fallbackProfile = providerProfiles[0] || null;
  const selected = previous && providerProfiles.some((profile) => profile.id === previous)
    ? providerProfiles.find((profile) => profile.id === previous) || null
    : activeProfile && providerProfiles.some((profile) => profile.id === activeProfile.id)

      ? activeProfile
      : fallbackProfile;

  if (selected) {
    select.value = selected.id;
    syncAgentProfileSelectValues(state.activeAgentProvider, selected.id);
    if (commandEl) commandEl.value = selected.loginCommand || '';
  } else {
    select.value = '';
    syncAgentProfileSelectValues(state.activeAgentProvider, '');
    if (commandEl) commandEl.value = '';
  }
}

/**
 * v3.8.612 — 설치 상태 카드를 **표를 돌며** 그린다.
 *
 * 예전엔 codex·claude 두 줄을 손으로 적어 두었다. 제공자가 늘어도 화면은 그대로였다
 * — 사장님이 "환경설정에는 왜 없니" 라고 하신 자리 중 하나다.
 */
function renderToolCards(status = state.agentStatus) {
  const row = $('agentModeToolStatus');
  if (!row) return;
  writeIfChanged(row, AGENT_PROVIDER_IDS.map((id) => `
    <div class="agent-mode-mini-card">
      <strong>${escapeHtml(AGENT_PROVIDER_META[id]?.label || id)}</strong>
      <span>${escapeHtml(getToolInstalledLabel(status?.tools?.[id]))}</span>
    </div>
  `).join(''));
}

function renderModeButtons() {
  const prefs = loadExecutionPrefs();
  const apiButton = $('executionModeApiBtn');
  const agentButton = $('executionModeAgentBtn');
  if (apiButton) apiButton.className = `agent-mode-choice ${prefs.mode === 'api' ? 'is-active' : ''}`;
  if (agentButton) agentButton.className = `agent-mode-choice ${prefs.mode === 'agent' ? 'is-active' : ''}`;

  // API mode needs the key inputs: open the folded "고급" once per session (the user can close it again).
  const keysAdvanced = $('apiKeysAdvanced');
  if (keysAdvanced && prefs.mode === 'api' && keysAdvanced.dataset.autoOpened !== '1') {
    keysAdvanced.open = true;
    keysAdvanced.dataset.autoOpened = '1';
  }
  const apiPanel = $('apiExecutionPanel');
  const agentPanel = $('agentExecutionPanel');
  const dualGrid = document.querySelector('.agent-mode-dual-grid');
  if (dualGrid) {
    dualGrid.classList.toggle('is-api-mode', prefs.mode === 'api');
    dualGrid.classList.toggle('is-agent-mode', prefs.mode === 'agent');
  }
  if (apiPanel) {
    apiPanel.classList.toggle('is-disabled', prefs.mode !== 'api');
    apiPanel.style.display = prefs.mode === 'api' ? '' : 'none';
  }
  if (agentPanel) {
    agentPanel.classList.toggle('is-disabled', prefs.mode !== 'agent');
    agentPanel.style.display = prefs.mode === 'agent' ? '' : 'none';
  }
}

function syncApiProviderSelectors() {
  const textSelect = $('apiTextProviderSelect');
  const imageSelect = $('apiImageProviderSelect');
  if (textSelect && textSelect.value !== state.activeApiTextProvider) textSelect.value = state.activeApiTextProvider;
  if (imageSelect && imageSelect.value !== state.activeApiImageProvider) imageSelect.value = state.activeApiImageProvider;
}

function renderApiProviderCards() {
  const target = $('apiProviderCards');
  if (!target) return;

  const text = API_TEXT_PROVIDERS.find((item) => item.id === state.activeApiTextProvider) || API_TEXT_PROVIDERS[0];
  const image = API_IMAGE_PROVIDERS.find((item) => item.id === state.activeApiImageProvider) || API_IMAGE_PROVIDERS[0];
  const cards = [
    { type: '글 생성', provider: text },
    { type: '이미지 생성', provider: image },
  ];

  const cardsChanged = writeIfChanged(target, cards.map(({ type, provider }, index) => {
    const ready = isApiProviderReady(provider);
    const card = `
      <div class="agent-mode-provider-card">
        <div class="agent-mode-provider-top">
          <div>
            <strong>${escapeHtml(type)} · ${escapeHtml(provider.label)}</strong>
            <span>${ready ? 'API 키 입력됨' : 'API 키 필요'}</span>
          </div>
          <span class="agent-mode-pill ${ready ? 'is-ready' : 'is-locked'}">${ready ? '사용 가능' : '미설정'}</span>
        </div>
        <div class="agent-mode-measure">
          <div class="agent-mode-gauge"><span style="width:${ready ? 100 : 0}%;"></span></div>
          <p>실측 사용량과 잔액은 제공사 대시보드 기준으로 확인합니다. ${escapeHtml(provider.note)}</p>
        </div>
        <div class="agent-mode-actions">
          <button type="button" data-open-url="${escapeHtml(provider.dashboardUrl)}">API 키/설정</button>
          <button type="button" data-open-url="${escapeHtml(provider.billingUrl)}">충전/사용량 보기</button>
        </div>
      </div>
    `;
    // The image API card is only needed when images are drawn by an API: keep it folded.
    return index === 1 ? `<details class="agent-mode-more"><summary>이미지 API 카드 (자세히)</summary>${card}</details>` : card;
  }).join(''));

  // Identical HTML keeps the old buttons - binding again would stack one more handler per redraw.
  if (cardsChanged) {
    target.querySelectorAll('[data-open-url]').forEach((button) => {
      button.addEventListener('click', () => openExternalUrl(button.getAttribute('data-open-url') || ''));
    });
  }
}

/**
 * v3.8.612 — 활성 탭 표시도 표를 돈다.
 * 예전엔 옛 id(agentProviderTabCodex/Claude)를 손으로 찾았다 —
 * 그대로 두면 Gemini 탭은 눌러도 강조가 안 붙어 "골라지지 않는 것처럼" 보인다.
 */
function renderAgentProviderTabs() {
  const active = normalizeAgentProviderId(state.activeAgentProvider);
  document.querySelectorAll('[data-agent-provider-tab]').forEach((tab) => {
    const id = tab.getAttribute('data-agent-provider-tab');
    tab.className = `agent-provider-tab ${id === active ? 'is-active' : ''}`;
  });
}

function renderAgentImageSettingsPanel(provider) {
  const settings = loadAgentImageSettings();
  const disabled = false;
  const disabledAttr = disabled ? 'disabled aria-disabled="true"' : '';
  const note = provider === 'gemini' ? 'Antigravity CLI는 글을 작성합니다. 이미지는 별도로 선택한 이미지 엔진으로 생성합니다.' : provider === 'muse-code' ? '썸네일과 소제목 이미지를 Muse Code 구독으로 생성합니다.' : provider === 'claude'
    ? 'Claude Code는 글만 생성합니다. 실제 이미지는 선택한 앱 이미지 엔진/API로 별도 생성합니다.'
    : 'Codex는 글만 생성합니다. 실제 이미지는 선택한 앱 이미지 엔진/API로 별도 생성합니다.';

  return `
    <div class="agent-image-policy-panel ${disabled ? 'is-disabled' : ''}">
      <div class="agent-image-policy-head">
        <div>
          <strong>이미지 생성 범위</strong>
          <span>${escapeHtml(note)}</span>
        </div>
        <span class="agent-mode-pill is-ready">${escapeHtml(getAgentImagePolicyLabel(settings.policy))}</span>
      </div>
      <div class="agent-image-policy-grid">
        ${AGENT_IMAGE_POLICY_OPTIONS.map((option) => `
          <button type="button" data-agent-image-policy="${escapeHtml(option.value)}" class="${settings.policy === option.value ? 'is-active' : ''}" ${disabledAttr}>
            <strong>${escapeHtml(option.label)}</strong>
            <span>${escapeHtml(option.hint)}</span>
          </button>
        `).join('')}
      </div>
      <div class="agent-thumb-text-row">
        <div>
          <strong>썸네일 텍스트</strong>
          <span>썸네일만 텍스트 포함 여부를 선택합니다. 소제목 이미지는 항상 텍스트 없음.</span>
        </div>
        <div class="agent-thumb-text-toggle">
          <button type="button" data-agent-thumb-text="include" class="${settings.thumbnailTextMode !== 'none' ? 'is-active' : ''}" ${disabledAttr}>포함</button>
          <button type="button" data-agent-thumb-text="none" class="${settings.thumbnailTextMode === 'none' ? 'is-active' : ''}" ${disabledAttr}>미포함</button>
        </div>
      </div>
    </div>
  `;
}

function renderAgentProviderPanel() {
  const detail = $('agentProviderDetail');
  if (!detail) return;

  const provider = normalizeAgentProviderId(state.activeAgentProvider);
  const meta = AGENT_PROVIDER_META[provider];
  const profile = getProviderProfile(provider);
  const tool = state.agentStatus?.tools?.[provider];
  const history = getLocalAgentHistory(provider);
  const allowed = isMaxAgentAllowed(state.agentStatus);
  const ready = isAgentProfileReady(profile);
  // One status line and one button. A check result older than 5 minutes no longer overrides what main reports.
  const recentCheck = state.lastLoginCheck?.[provider];
  const connect = describeAgentConnect(
    classifyAgentConnect({ tool, profile, check: recentCheck && Date.now() - recentCheck.at < 5 * 60 * 1000 ? recentCheck : null }),
    meta.label,
  );
  const progress = state.agentConnectProgress?.[provider];
  const loginLabel = getProviderLoginLabel(provider, profile);
  const gaugeLabel = provider === 'claude'
    ? '공식 5시간 세션 잔여량'
    : '공식 구독 잔여량';

  const panelChanged = writeIfChanged(detail, `
    <div class="agent-mode-provider-card">
      <div class="agent-mode-provider-top">
        <div>
          <strong>${escapeHtml(meta.title)}</strong>
          <span class="agent-connect-line is-${connect.tone}">${escapeHtml(connect.line)}</span>
        </div>
        <!-- v3.8.714: 확인 전이면 "확인 중" — 무제한 사용자에게 "3개월 이상 필요"는 거짓말이다 -->
        ${allowed ? '' : `<span class="agent-mode-pill is-locked">${state.agentStatus?.ok === true ? '등급 부족' : '확인 중…'}</span>`}
      </div>

      ${provider === 'gemini' ? '<p>Antigravity CLI는 이 기기에 로그인한 Google 계정으로 글을 작성합니다. 이미지는 선택한 이미지 엔진에서 생성합니다.</p>' : ''}
      ${provider === 'muse-code' ? '<p>글과 자동 이미지는 Muse Code 구독으로 생성합니다. API 키 없이 Meta 계정으로 로그인하세요. 구독이 없거나 한도를 소진하면 중지합니다.</p>' : ''}
      <div class="agent-connect-row">
        <button type="button" class="agent-mode-primary-action" data-agent-connect="${escapeHtml(provider)}" ${connect.disabled ? 'disabled' : ''}>${escapeHtml(connect.buttonLabel)}</button>
      </div>
      <div id="agentConnectProgress" class="agent-connect-progress is-${progress?.tone || 'info'}" role="status" aria-live="polite">${escapeHtml(progress?.line || '')}</div>

      <details class="agent-mode-more"${state.agentMoreOpen ? ' open' : ''}>
      <summary>자세히</summary>
      <div class="agent-mode-provider-layout">
        <div class="agent-mode-provider-main">
          <div class="agent-mode-plan-grid">
            <div>
              <strong>현재 구독 플랜</strong>
              <span>앱에서 자동 실측 불가</span>
            </div>
              <div>
                <strong>공식 사용량 기준</strong>
                <span>${provider === 'gemini' ? 'Google 계정별 한도 · agy usage' : provider === 'muse-code' ? '5시간 · 주간 공유 한도' : provider === 'claude' ? '5시간 세션/동적 제한' : 'Plus/Pro 또는 Workspace Analytics'}</span>
              </div>
            <div>
              <strong>이 앱 작업 기록</strong>
              <span>${history.runs}회 · ${history.windowText}</span>
            </div>
            <div>
              <strong>실측 토큰 기록</strong>
              <span>${history.measuredJobs}회 · 입력 ${history.inputTokens.toLocaleString()} / 출력 ${history.outputTokens.toLocaleString()}</span>
            </div>
            <div>
              <strong>실측 비용 기록</strong>
              <span>${history.costUsd > 0 ? `$${history.costUsd.toFixed(4)}` : '제공 시 표시'}</span>
            </div>
          </div>

          <div class="agent-mode-measure">
            <div class="agent-mode-gauge is-unknown"><span style="width:0%;"></span></div>
            <p><b>${escapeHtml(gaugeLabel)}:</b> ${escapeHtml(meta.measuredStatus)}</p>
            <p>${escapeHtml(meta.estimateText)}</p>
            <p>로컬 기록 리셋까지 ${escapeHtml(history.nextResetText)} 남았습니다. 토큰/비용은 CLI가 반환한 경우에만 실측으로 기록됩니다.</p>
          </div>

          <!-- v3.8.282: 플랜별 글 작성 가능 수 — 도구 선택 도움 -->
          ${['gemini', 'muse-code'].includes(provider) ? '' : provider === 'claude' ? `
          <div style="margin-top:14px;padding:14px;background:rgba(34,197,94,0.05);border:1px solid rgba(34,197,94,0.25);border-radius:10px;">
            <div style="font-size:13px;font-weight:800;color:#86efac;margin-bottom:10px;">📊 Claude Code 플랜별 글 작성 가능 수 (v3.8.281 single shot 기준)</div>
            <table style="width:100%;border-collapse:collapse;font-size:11px;">
              <thead>
                <tr style="border-bottom:1px solid rgba(34,197,94,0.3);">
                  <th style="text-align:left;padding:6px 8px;color:#a7f3d0;font-weight:700;">플랜</th>
                  <th style="text-align:right;padding:6px 8px;color:#a7f3d0;font-weight:700;">가격/월</th>
                  <th style="text-align:right;padding:6px 8px;color:#a7f3d0;font-weight:700;">5시간</th>
                  <th style="text-align:right;padding:6px 8px;color:#a7f3d0;font-weight:700;">하루(8h)</th>
                  <th style="text-align:right;padding:6px 8px;color:#a7f3d0;font-weight:700;">월</th>
                </tr>
              </thead>
              <tbody>
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                  <td style="padding:6px 8px;color:#cbd5e1;">Pro</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">$20</td>
                  <td style="text-align:right;padding:6px 8px;color:#fff;font-weight:700;">15글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">30글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">600~1,500</td>
                </tr>
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                  <td style="padding:6px 8px;color:#cbd5e1;">Max 5x</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">$100</td>
                  <td style="text-align:right;padding:6px 8px;color:#fff;font-weight:700;">75글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">150글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">4,500~6,000</td>
                </tr>
                <tr>
                  <td style="padding:6px 8px;color:#cbd5e1;">Max 20x</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">$200</td>
                  <td style="text-align:right;padding:6px 8px;color:#fff;font-weight:700;">300글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">600+</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">무제한급</td>
                </tr>
              </tbody>
            </table>
            <div style="font-size:10px;color:#94a3b8;margin-top:8px;line-height:1.5;">
              ⚠️ 추정치 (글 1개당 약 13,000 토큰 / Claude Sonnet 4.6 기준). Anthropic 정책에 따라 변동.
            </div>
          </div>
          ` : `
          <div style="margin-top:14px;padding:14px;background:rgba(59,130,246,0.05);border:1px solid rgba(59,130,246,0.25);border-radius:10px;">
            <div style="font-size:13px;font-weight:800;color:#93c5fd;margin-bottom:10px;">📊 Codex 플랜별 글 작성 가능 수 (v3.8.281 single shot 기준)</div>
            <table style="width:100%;border-collapse:collapse;font-size:11px;">
              <thead>
                <tr style="border-bottom:1px solid rgba(59,130,246,0.3);">
                  <th style="text-align:left;padding:6px 8px;color:#bfdbfe;font-weight:700;">플랜</th>
                  <th style="text-align:right;padding:6px 8px;color:#bfdbfe;font-weight:700;">가격/월</th>
                  <th style="text-align:right;padding:6px 8px;color:#bfdbfe;font-weight:700;">5시간</th>
                  <th style="text-align:right;padding:6px 8px;color:#bfdbfe;font-weight:700;">하루(8h)</th>
                  <th style="text-align:right;padding:6px 8px;color:#bfdbfe;font-weight:700;">월</th>
                </tr>
              </thead>
              <tbody>
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05);">
                  <td style="padding:6px 8px;color:#cbd5e1;">Plus</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">$20</td>
                  <td style="text-align:right;padding:6px 8px;color:#fff;font-weight:700;">6글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">10~16글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">120~600</td>
                </tr>
                <tr>
                  <td style="padding:6px 8px;color:#cbd5e1;">Pro</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">$200</td>
                  <td style="text-align:right;padding:6px 8px;color:#fff;font-weight:700;">30글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">60글</td>
                  <td style="text-align:right;padding:6px 8px;color:#cbd5e1;">1,800~3,000</td>
                </tr>
              </tbody>
            </table>
            <div style="font-size:10px;color:#94a3b8;margin-top:8px;line-height:1.5;">
              ⚠️ 추정치 (글 1개당 약 13,000 토큰 / GPT-5 기준). OpenAI 정책에 따라 변동.
            </div>
          </div>
          `}

          <!-- v3.8.275: 이미지 생성 범위 카드 임시 숨김 (Codex/Claude Code는 글만 생성, 이미지는 별도 엔진/API).
               향후 에이전트가 이미지도 생성 가능한지 연구 후 재추가 예정. -->
        </div>

        <aside class="agent-mode-action-panel">
          <strong>빠른 작업</strong>
          ${tool?.installed ? '' : `<button type="button" class="agent-mode-primary-action" data-install-agent="${escapeHtml(provider)}">${escapeHtml(`${meta.label} 설치하기`)}</button>`}
          ${provider === 'muse-code' ? '' : `
          <!-- v3.8.766: 복사하지 않고 이 PC 로그인 폴더를 그대로 쓴다(복사본은 1회용 토큰 때문에 죽었다). 기본 선택지라 맨 앞에 둔다. -->
          <button type="button" class="agent-mode-primary-action" data-agent-import-system="${escapeHtml(provider)}">PC 로그인 그대로 쓰기</button>`}
          <details class="agent-mode-advanced" ${['gemini', 'muse-code'].includes(provider) ? 'hidden' : ''}>
            <summary>고급</summary>
            <button type="button" class="agent-mode-primary-action" data-agent-add-account="${escapeHtml(provider)}">따로 쓸 계정 만들기</button>
          </details>
          <button type="button" class="agent-mode-primary-action" data-agent-login="${escapeHtml(provider)}">${escapeHtml(ready ? `${meta.label} 로그인 완료 확인` : `${meta.label} 로그인 창 열기`)}</button>
          <button type="button" data-agent-refresh="true">상태 새로고침</button>
          <div class="agent-mode-link-grid">
            <button type="button" data-open-url="${escapeHtml(meta.planUrl)}">현재 플랜</button>
            <button type="button" data-open-url="${escapeHtml(meta.analyticsUrl)}">사용량</button>
            <button type="button" data-open-url="${escapeHtml(meta.upgradeUrl)}">업그레이드</button>
            <button type="button" data-open-url="${escapeHtml(meta.docsUrl)}">공식 기준</button>
          </div>
        </aside>
      </div>
      </details>
    </div>
  `);

  if (panelChanged) bindAgentProviderPanel(detail, provider);

  const modalRunButton = $(RUN_AGENT_JOB_BTN_ID);
  if (modalRunButton && !modalRunButton.disabled) modalRunButton.textContent = `${meta.label}로 생성`;
  renderAgentProviderTabs();
  renderSettingsProfileSelect();
}

/**
 * Click handlers of the provider panel. Called only when the panel HTML was actually replaced:
 * redrawing identical HTML keeps the old buttons, so binding again stacked one more handler per redraw
 * (a click then ran the action several times).
 */
function bindAgentProviderPanel(detail, provider) {
  detail.querySelectorAll('[data-agent-connect]').forEach((button) => {
    button.addEventListener('click', () => connectAgent(button.getAttribute('data-agent-connect') || provider, button));
  });
  const more = detail.querySelector('details.agent-mode-more');
  more?.addEventListener('toggle', () => { state.agentMoreOpen = more.open; });
  detail.querySelectorAll('[data-open-url]').forEach((button) => {
    button.addEventListener('click', () => openExternalUrl(button.getAttribute('data-open-url') || ''));
  });
  detail.querySelectorAll('[data-install-agent]').forEach((button) => {
    button.addEventListener('click', () => installAgentTool(button.getAttribute('data-install-agent') || provider, button));
  });
  detail.querySelectorAll('[data-agent-add-account]').forEach((button) => {
    button.addEventListener('click', async () => {
      const selectedProvider = button.getAttribute('data-agent-add-account') || provider;
      button.disabled = true;
      const previousText = button.textContent;
      button.textContent = '계정 추가 중...';
      try {
        const profile = await createAgentProfile(selectedProvider, { isolated: true });
        if (profile?.id) {
          await startAgentLogin(selectedProvider, profile.id);
        }
      } finally {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = previousText;
        }
      }
    });
  });
  detail.querySelectorAll('[data-agent-import-system]').forEach((button) => {
    button.addEventListener('click', async () => {
      const selectedProvider = button.getAttribute('data-agent-import-system') || provider;
      const previousText = button.textContent;
      button.disabled = true;
      button.textContent = '연결 중...';
      try {
        const api = getBridgeApi();
        const result = await api?.invoke?.('agent-mode:import-system-login', { provider: selectedProvider });
        if (!result?.ok) {
          setSettingsStatus(result?.error || 'PC 로그인을 연결하지 못했습니다.');
          alert(result?.error || 'PC 로그인을 연결하지 못했습니다.');
          return;
        }
        setSettingsStatus(result.message || 'PC 로그인을 연결했습니다.');
        if (!result.ready) alert(result.message || '연결했지만 확인에 실패했습니다. 다시 로그인이 필요합니다.');
        await refreshAgentSettingsAndVerify(selectedProvider);
      } catch (error) {
        setSettingsStatus(`PC 로그인 연결 실패: ${error?.message || error}`);
      } finally {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = previousText;
        }
      }
    });
  });
  detail.querySelectorAll('[data-agent-login]').forEach((button) => {
    button.addEventListener('click', () => {
      const selectedProvider = button.getAttribute('data-agent-login') || provider;
      const selectedProfileId = getActiveAgentProfile(selectedProvider)?.id || '';
      startAgentLogin(selectedProvider, selectedProfileId);
    });
  });
  detail.querySelectorAll('[data-agent-refresh]').forEach((button) => {
    button.addEventListener('click', async () => {
      const previousText = button.textContent;
      button.disabled = true;
      button.textContent = '실제 연동 확인 중...';
      try {
        await refreshAgentSettingsAndVerify(provider);
      } finally {
        if (button.isConnected) {
          button.disabled = false;
          button.textContent = previousText;
        }
      }
    });
  });
  detail.querySelectorAll('[data-agent-image-policy]').forEach((button) => {
    button.addEventListener('click', () => {
      const policy = button.getAttribute('data-agent-image-policy') || 'all';
      saveAgentImageSettings({ policy });
      syncMainImagePlacementSelect(policy);
      renderAgentProviderPanel();
      refreshGlobalAiModelBadge();
    });
  });
  detail.querySelectorAll('[data-agent-thumb-text]').forEach((button) => {
    button.addEventListener('click', () => {
      saveAgentImageSettings({ thumbnailTextMode: button.getAttribute('data-agent-thumb-text') || 'include' });
      renderAgentProviderPanel();
      refreshGlobalAiModelBadge();
    });
  });
}

function getAgentReadinessActionLabel(check = {}) {
  const action = check.action || '';
  if (action === 'agent-login') return 'Agent 로그인하기';
  if (action === 'agent-recheck') return '다시 확인';
  if (action === 'dropshot-login') return 'Dropshot 로그인/연동';
  if (action === 'muse-code-login') return 'Muse Code 연결';
  if (action === 'muse-login') return '뮤즈 API 설정';
  if (action === 'genspark-login') return '젠스파크 로그인하기';
  if (action === 'flow-login') return 'Flow 로그인하기';
  if (action === 'blogger-auth') return 'Blogger OAuth 인증';
  if (action === 'tistory-login') return 'Tistory 로그인하기';
  if (action === 'image-api') return '이미지 API 키 입력';
  if (action === 'wordpress-settings' || action === 'platform-settings') return '플랫폼 설정 열기';
  return '바로 연동하기';
}

function openAgentPlatformSettings(fieldId = '') {
  try { window.switchSettingsTab?.('platform'); } catch {}
  setTimeout(() => {
    const target = fieldId ? $(fieldId) : $('tab-platform');
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    target?.focus?.({ preventScroll: true });
  }, 60);
}

async function openAgentIntegrationFix(check = {}) {
  const action = check.action || '';
  if (action === 'agent-recheck') {
    await refreshAgentSettingsAndVerify(state.activeAgentProvider);
    return;
  }
  if (action === 'agent-login') {
    let profile = getSelectedAgentProfile();
    if (!profile) profile = await createAgentProfile(state.activeAgentProvider);
    if (profile?.id) await startAgentLogin(profile.provider || state.activeAgentProvider, profile.id);
    return;
  }
  if (action === 'dropshot-login') {
    if (typeof window.runDropshotLogin === 'function') {
      await window.runDropshotLogin();
    } else {
      setSettingsStatus('Dropshot 로그인 도구를 불러오지 못했습니다. 앱을 다시 실행해주세요.', 'error');
    }
    return;
  }
  if (action === 'muse-code-login') { await connectAgent('muse-code'); return; }
  if (action === 'muse-login') { await window.handleMuseLogin?.(); return; }
  if (action === 'genspark-login') {
    if (typeof window.handleGensparkLogin === 'function') {
      await window.handleGensparkLogin();
    } else {
      setSettingsStatus('젠스파크 로그인 도구를 불러오지 못했습니다. 앱을 다시 실행해주세요.', 'error');
    }
    return;
  }
  if (action === 'flow-login') {
    if (typeof window.runImageFxLogin === 'function') {
      await window.runImageFxLogin();
    } else {
      setSettingsStatus('Flow 로그인 도구를 불러오지 못했습니다. 앱을 다시 실행해주세요.', 'error');
    }
    return;
  }
  if (action === 'blogger-auth') {
    openAgentPlatformSettings('bloggerAuthBtn');
    setTimeout(() => {
      if (typeof window.authenticateBlogger === 'function') window.authenticateBlogger();
      else $('bloggerAuthBtn')?.click();
    }, 120);
    return;
  }
  if (action === 'tistory-login') {
    openAgentPlatformSettings('tistoryBlogName');
    setTimeout(() => window.openTistoryLoginFromSettings?.(), 120);
    return;
  }
  if (action === 'image-api') {
    setExecutionMode('api');
    const keyId = check.keyId || '';
    setTimeout(() => {
      const field = $(keyId);
      field?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      field?.focus?.({ preventScroll: true });
    }, 80);
    setSettingsStatus('이미지 API 키를 입력한 뒤 Agent 모드를 다시 선택하고 실제 연동 새로고침을 눌러주세요.', 'warning');
    return;
  }
  openAgentPlatformSettings(action === 'wordpress-settings' ? 'wordpressSiteUrl' : '');
}

function renderAgentExecutionReadiness() {
  const host = $('agentModeExecutionReadiness');
  if (!host) return;
  const agentMode = state.executionMode === 'agent';
  host.style.display = agentMode ? '' : 'none';
  if (!agentMode) return;

  const snapshot = state.executionReadiness;
  const pending = state.executionReadinessPending === true;
  const checks = Array.isArray(snapshot?.checks) ? snapshot.checks : [];
  const allReady = snapshot?.ready === true;
  const firstBlocked = checks.find((check) => !check.ready && check.action);
  const checkedText = snapshot?.checkedAt
    ? new Date(snapshot.checkedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '아직 실제 확인 전';

  host.innerHTML = `
    <div class="agent-mode-readiness-head">
      <div>
        <strong>Agent 실행 준비 상태</strong>
        <span>${pending ? '각 연동을 실제로 확인 중입니다.' : (snapshot?.message || '실제 연동 새로고침을 누르면 로그인, 이미지, 발행 설정을 각각 확인합니다.')}</span>
      </div>
      <span class="agent-mode-pill ${allReady ? 'is-ready' : 'is-locked'}">${pending ? '확인 중' : (allReady ? '전체 준비 완료' : '연동 필요')}</span>
    </div>
    <div class="agent-mode-readiness-grid">
      ${checks.length ? checks.map((check) => `
        <div class="agent-mode-readiness-item ${check.ready ? 'is-ready' : 'is-blocked'}">
          <span class="agent-mode-readiness-icon">${check.ready ? '✓' : '!'}</span>
          <div>
            <strong>${escapeHtml(check.label)}</strong>
            <span>${escapeHtml(check.detail)}</span>
          </div>
        </div>
      `).join('') : `
        <div class="agent-mode-readiness-item is-pending">
          <span class="agent-mode-readiness-icon">?</span>
          <div><strong>실제 연동 확인 전</strong><span>새로고침 전에는 준비 완료로 표시하지 않습니다.</span></div>
        </div>
      `}
    </div>
    <div class="agent-mode-readiness-actions">
      <span>마지막 확인: ${escapeHtml(checkedText)}</span>
      <div>
        <button type="button" data-agent-readiness-refresh="true" ${pending ? 'disabled' : ''}>실제 연동 새로고침</button>
        ${firstBlocked ? `<button type="button" class="agent-mode-primary-action" data-agent-readiness-fix="${escapeHtml(firstBlocked.id)}" ${pending ? 'disabled' : ''}>바로 연동하기</button>` : ''}
      </div>
    </div>
  `;

  host.querySelector('[data-agent-readiness-refresh]')?.addEventListener('click', () => {
    verifyAgentExecutionReadiness({ showStatus: true });
  });
  host.querySelector('[data-agent-readiness-fix]')?.addEventListener('click', async (event) => {
    const id = event.currentTarget?.getAttribute('data-agent-readiness-fix');
    const target = checks.find((check) => check.id === id);
    if (target) await openAgentIntegrationFix(target);
  });
}

/**
 * 왜 막혔는지 사실대로 말한다 (v3.8.714).
 *
 * 사장님: "에이전트 모드는 3개월 이상 코드에서 사용할 수 있습니다 떠있는데 난 영구제인데 왜뜨냐"
 *
 * 실측 — 백엔드는 `tier: unlimited · 무제한 · allowed: true` 로 제대로 답하고 있었다.
 * 화면이 **상태를 받아오기 전에** 막으면서, 이유를 모른 채 "3개월 이상" 이라고 말한 것이다.
 * 확인을 못 했으면 못 했다고 하고, 등급이 모자라면 지금 등급을 같이 보여준다.
 */
function agentBlockedMessage(status) {
  if (!status || status.ok !== true) {
    return '라이선스 상태를 아직 확인하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
  }
  return status.message
    || `Agent 모드는 ${status.requiredName || '스탠다드'} 이상 코드에서 열립니다. (현재 등급: ${status.currentName || '확인 안 됨'})`;
}

async function setExecutionMode(mode) {
  const nextMode = mode === 'agent' ? 'agent' : 'api';
  /**
   * ⚡ v3.8.749 — 배지·엔진은 **바로** 바뀐다. 느린 CLI 감지를 기다리지 않는다.
   *
   * 사장님: "배지랑 엔진은 에이전트 선택하면 바로 바뀌어야 되는데 바뀌는 속도가 너무 느린데"
   * 예전엔 상태 저장(saveExecutionPrefs)이 CLI 감지(loadAgentModeStatus(true)) **뒤**에 있었다.
   * 배지는 저장된 값을 읽으므로 감지가 끝날 때까지 옛 값(api)을 보여 줬다.
   * 먼저 저장·반영하고, 라이선스 게이트는 그 뒤에 본다 — 막히면 아래에서 api 로 되돌리고 알린다.
   */
  state.executionMode = nextMode;
  saveExecutionPrefs();
  applyExecutionModeToApp();
  renderAgentSettingsSection();
  refreshGlobalAiModelBadge();
  if (nextMode === 'agent') {
    // v3.8.714: 상태를 안 받아 온 채로 막지 않는다 — 무제한(영구) 사용자가 "3개월 이상" 안내를 받았다
    let status = state.agentStatus;
    if (!status || status.ok !== true) status = await loadAgentModeStatus(true);
    if (!isMaxAgentAllowed(status)) {
      alert(agentBlockedMessage(status));
      state.executionMode = 'api';
      saveExecutionPrefs();
      applyExecutionModeToApp();
      renderAgentSettingsSection();
      refreshGlobalAiModelBadge();
      return;
    }
  }
  addLog(`실행 모드를 ${state.executionMode === 'agent' ? 'Agent 모드' : 'API 키 모드'}로 변경했습니다.`, 'info');
  if (state.executionMode === 'agent') {
    // v3.8.749 — 확인 결과를 돌려준다. 배지가 이걸 받아 "로그인 안 됨 → 되돌림" 을 판단한다(확인을 두 번 돌리지 않으려고)
    return verifyAgentExecutionReadiness({ showStatus: false });
  }
  return null;
}

function setAgentProvider(provider) {
  state.activeAgentProvider = normalizeAgentProviderId(provider);
  state.executionReadiness = null;
  queueMicrotask(() => window.applyAgentImageSettingsVisibility?.());
  state.articleTask = '';
  state.imageTask = '';
  if (state.payload) {
    state.articleTask = buildCodexArticleTask(state.payload);
    state.imageTask = buildCodexImageTask(state.payload);
    setModalValues();
  }
  saveExecutionPrefs();
  renderAgentSettingsSection();
  refreshGlobalAiModelBadge();
}

function setApiProvider(kind, providerId) {
  if (kind === 'image') {
    state.activeApiImageProvider = API_IMAGE_PROVIDERS.some((item) => item.id === providerId) ? providerId : 'stability';
  } else {
    state.activeApiTextProvider = API_TEXT_PROVIDERS.some((item) => item.id === providerId) ? providerId : 'gemini';
  }
  saveExecutionPrefs();
  renderAgentSettingsSection();
  refreshGlobalAiModelBadge();
}

function applyExecutionModeToApp() {
  const prefs = loadExecutionPrefs();
  const agentSelected = prefs.mode === 'agent';
  const apiInputIds = [
    'openaiKey', 'geminiKey', 'claudeKey', 'perplexityKey', 'dalleApiKey',
    'pexelsApiKey', 'stabilityApiKey', 'deepInfraApiKey', 'prodiaApiKey',
    'leonardoKey', 'coupangAccessKey', 'coupangSecretKey', 'naverCustomerId',
    'naverSecretKey', 'youtubeApiKey',
    'generationEngine',
  ];

  apiInputIds.forEach((id) => {
    const el = $(id);
    if (el) el.disabled = id === 'generationEngine' ? agentSelected : false;
  });

  const apiTextProviderSelect = $('apiTextProviderSelect');
  if (apiTextProviderSelect) apiTextProviderSelect.disabled = agentSelected;
  const apiImageProviderSelect = $('apiImageProviderSelect');
  if (apiImageProviderSelect) apiImageProviderSelect.disabled = agentSelected;

  ['agentModeSettingsStartLogin', 'agentModeSettingsRefresh', 'agentUsageResetBtn', 'agentModeSettingsProfileSelect'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = !agentSelected;
  });

  document.querySelectorAll('[data-agent-mode-original-display]').forEach((node) => {
    node.style.display = node.dataset.agentModeOriginalDisplay || '';
    delete node.dataset.agentModeOriginalDisplay;
  });

  document.querySelectorAll('input[name="primaryGeminiTextModel"]').forEach((el) => {
    el.disabled = agentSelected;
  });

  const tab = $('tab-api-keys');
  const agentHiddenBlocks = new Set();
  const addAgentHiddenBlock = (el) => {
    if (!el || !tab) return;
    let node = el.parentElement;
    while (node && node.parentElement !== tab) {
      node = node.parentElement;
    }
    if (node && node.id !== SETTINGS_SECTION_ID) {
      agentHiddenBlocks.add(node);
    }
  };

  addAgentHiddenBlock($('textEnginePicker'));
  [
    ...apiInputIds,
    'openaiKeyHidden', 'pexelsApiKeyHidden', 'stabilityApiKeyHidden', 'dalleApiKeyHidden',
  ].forEach((id) => addAgentHiddenBlock($(id)));
  document.querySelectorAll('input[name="primaryGeminiTextModel"]').forEach(addAgentHiddenBlock);

  agentHiddenBlocks.forEach((node) => {
    if (!node.dataset.agentModeOriginalDisplay) {
      node.dataset.agentModeOriginalDisplay = node.style.display || '';
    }
    node.style.display = agentSelected ? 'none' : node.dataset.agentModeOriginalDisplay;
  });

  const runButton = $(RUN_AGENT_JOB_BTN_ID);
  if (runButton) runButton.disabled = !agentSelected;
  const openButton = $('openCodexWorkshopBtn');
  if (openButton) openButton.disabled = !agentSelected || !isMaxAgentAllowed(state.agentStatus);

  renderModeButtons();
}

function renderAgentSettingsSection() {
  const section = $(SETTINGS_SECTION_ID);
  if (!section) return;

  loadExecutionPrefs();
  const status = state.agentStatus;
  const badge = $('agentModeSettingsBadge');
  const summary = $('agentModeSettingsSummary');
  const description = $('agentModeSettingsDescription');

  if (badge) {
    const allowed = isMaxAgentAllowed(status);
    badge.textContent = !status ? '확인 중' : state.executionMode === 'agent' ? (allowed ? 'Agent 모드' : 'Agent 잠김') : 'API 키 모드';
    badge.className = `agent-mode-pill ${state.executionMode === 'agent' && allowed ? 'is-ready' : state.executionMode === 'api' ? '' : 'is-locked'}`;
  }

  if (summary) {
    summary.textContent = status
      ? `현재 코드: ${status.currentName || '확인 실패'} · Max 기준: ${status.requiredName || '스탠다드 (3개월)'}`
      : '라이선스와 설치 도구를 확인하고 있습니다.';
  }

  if (description) {
    description.textContent = state.executionMode === 'agent'
      ? 'Agent 모드가 선택되어 아래 AI 텍스트 엔진과 API 키 입력칸은 숨겨집니다. 아래에서 에이전트를 선택하세요.'
      : 'API 키 모드가 선택되었습니다. 아래 API 키 입력칸과 기존 모델 선택 UI를 사용합니다.';
  }

  renderToolCards(status);
  renderModeButtons();
  syncApiProviderSelectors();
  applyExecutionModeToApp();
  renderApiProviderCards();
  renderAgentProviderPanel();
  renderSettingsProfileSelect();
  renderAgentExecutionReadiness();
}

function ensureAgentSettingsSection() {
  if ($(SETTINGS_SECTION_ID)) {
    renderAgentSettingsSection();
    return;
  }

  const tab = $('tab-api-keys');
  if (!tab) return;

  const section = document.createElement('section');
  section.id = SETTINGS_SECTION_ID;
  section.className = 'agent-mode-settings agent-mode-settings-compact';
  section.innerHTML = `
    <div class="agent-mode-settings-head">
      <div>
        <div class="agent-mode-eyebrow">AI 실행 방식</div>
        <h3>API 키 모드 / Agent 모드</h3>
        <details class="agent-mode-help"><summary>설명 보기</summary><p id="agentModeSettingsDescription">API 모드에서는 키 입력칸을 보여주고, Agent 모드에서는 키 입력칸과 모델 선택을 숨깁니다.</p></details>
      </div>
      <span id="agentModeSettingsBadge" class="agent-mode-pill">확인 중</span>
    </div>

    <div class="agent-mode-summary" id="agentModeSettingsSummary">상태 확인 중...</div>

    <div class="agent-mode-mode-switch">
      <button type="button" id="executionModeApiBtn" class="agent-mode-choice">API 키 모드</button>
      <button type="button" id="executionModeAgentBtn" class="agent-mode-choice">Agent 모드</button>
    </div>

    <div class="agent-mode-dual-grid">
      <div class="agent-mode-execution-panel" id="apiExecutionPanel">
        <div class="agent-mode-panel-title">
          <strong>API 키 충전형</strong>
          <span>선택한 API 키만 사용합니다. Agent 실행은 꺼집니다.</span>
        </div>
        <div class="agent-mode-control-grid">
          <label>
            <span>글 생성 API</span>
            <select id="apiTextProviderSelect">
              ${API_TEXT_PROVIDERS.map((provider) => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.label)}</option>`).join('')}
            </select>
          </label>
          <label>
            <span>이미지 생성 API</span>
            <select id="apiImageProviderSelect">
              ${API_IMAGE_PROVIDERS.map((provider) => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.label)}</option>`).join('')}
            </select>
          </label>
        </div>
        <div id="apiProviderCards" class="agent-mode-provider-list"></div>
      </div>

      <div class="agent-mode-execution-panel" id="agentExecutionPanel">
        <div class="agent-mode-panel-title">
          <strong>Agent 구독형</strong>
          <span>3개월 이상 코드에서 Codex · Claude Code · Antigravity CLI · Muse Code 구독 계정으로 실행합니다. API 키 입력칸은 꺼집니다.</span>
        </div>
        <div class="agent-mode-tool-row" id="agentModeToolStatus"></div>
        <!-- v3.8.612: 탭도 표를 돌며 그린다. 손으로 적어 두면 제공자가 늘어도 화면은 그대로다 -->
        <div class="agent-provider-tabs">
          ${AGENT_PROVIDER_IDS.map((id) => `<button type="button" id="agentProviderTab-${id}" data-agent-provider-tab="${id}" class="agent-provider-tab">${escapeHtml(AGENT_PROVIDER_META[id]?.label || id)}</button>`).join('')}
        </div>
        <div id="agentProviderDetail"></div>
        <div class="agent-mode-control-grid" style="margin-top:10px; margin-bottom:2px;">
          <label>
            <span>계정 선택</span>
            <select id="agentModeSettingsProfileSelect"></select>
          </label>
          <div class="agent-mode-maintenance-actions">
            <button type="button" id="agentModeSettingsStartLogin">선택 계정 로그인</button>
            <button type="button" id="agentModeSettingsRefresh">상태 새로고침</button>
          </div>
        </div>

        <div id="agentModeExecutionReadiness" class="agent-mode-readiness"></div>

        <div class="agent-mode-maintenance-actions">
          <button type="button" id="agentUsageResetBtn">로컬 기록 초기화</button>
        </div>
        <textarea id="agentModeSettingsLoginCommand" class="codex-workshop-textarea codex-workshop-code" style="display:none;" readonly></textarea>
      </div>
    </div>

    <div id="agentModeSettingsStatus" class="codex-workshop-note" style="display:none;"></div>
    <div class="agent-mode-footnote">원칙: 실측 불가능한 잔여량은 숫자로 표시하지 않습니다. API는 제공사 대시보드, Agent는 공식 구독/Analytics 화면 기준으로 확인합니다.</div>
  `;

  const firstBlock = tab.firstElementChild;
  if (firstBlock) {
    firstBlock.insertAdjacentElement('afterend', section);
  } else {
    tab.insertBefore(section, tab.firstChild);
  }

  $('executionModeApiBtn')?.addEventListener('click', () => setExecutionMode('api'));
  $('executionModeAgentBtn')?.addEventListener('click', () => setExecutionMode('agent'));
  $('apiTextProviderSelect')?.addEventListener('change', (event) => setApiProvider('text', event.target?.value));
  $('apiImageProviderSelect')?.addEventListener('change', (event) => setApiProvider('image', event.target?.value));
  // v3.8.612: 탭이 표에서 그려지므로 배선도 표를 돈다
  document.querySelectorAll('[data-agent-provider-tab]').forEach((tab) => {
    tab.addEventListener('click', () => setAgentProvider(tab.getAttribute('data-agent-provider-tab')));
  });
  $('agentModeSettingsProfileSelect')?.addEventListener('change', () => {
    const profile = getSelectedProfileByUi(state.activeAgentProvider);
    if (profile) {
      setActiveAgentProfile(state.activeAgentProvider, profile.id);
      renderAgentProfileSelect();
    }
  });
  $('agentModeSettingsStartLogin')?.addEventListener('click', () => startAgentLogin(
    state.activeAgentProvider,
    $('agentModeSettingsProfileSelect')?.value || '',
  ));
  $('agentModeSettingsRefresh')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const previousText = button?.textContent || '';
    if (button) {
      button.disabled = true;
      button.textContent = '실제 연동 확인 중...';
    }
    try {
      await refreshAgentSettingsAndVerify(
        state.activeAgentProvider,
        $('agentModeSettingsProfileSelect')?.value || '',
      );
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = previousText || '상태 새로고침';
      }
    }
  });
  $('agentUsageResetBtn')?.addEventListener('click', () => {
    resetAgentUsageWindow();
    setSettingsStatus('이 앱의 로컬 Agent 실행 기록을 초기화했습니다.');
  });

  renderUsagePanels();
  renderAgentSettingsSection();
}

export function ensureAgentModeSettingsSection() {
  ensureStyles();
  loadExecutionPrefs();
  ensureAgentSettingsSection();
  applyExecutionModeToApp();
  return $(SETTINGS_SECTION_ID);
}

function getTopic(payload = {}) {
  // URL 모드에서는 숨겨진 입력란이나 큐의 표시용 키워드를 주제로 사용하지 않는다.
  if (payload.urlBasedGeneration === true) return '';
  return payload.title || payload.topic || payload.keywords?.[0]?.keyword || $('keywordInput')?.value?.trim() || '';
}

function hasGenerationInput(payload = {}) {
  return payload.urlBasedGeneration === true
    ? getReferenceLines(payload).length > 0
    : !!getTopic(payload).trim();
}

function normalizePlatformName(platform = '') {
  const value = String(platform || '').toLowerCase();
  if (value.includes('wordpress') || value.includes('wp')) return 'WordPress';
  if (value.includes('blogger') || value.includes('blogspot')) return 'Blogspot';
  if (value.includes('tistory')) return 'Tistory';
  if (value.includes('naver')) return 'Naver Blog';
  return 'Blog';
}

function getReferenceLines(payload = {}) {
  const urls = [
    payload.sourceUrl,
    ...(Array.isArray(payload.manualCrawlUrls) ? payload.manualCrawlUrls : []),
    ...(payload.urlBasedGeneration === true && Array.isArray(payload.affiliateLinks) ? payload.affiliateLinks : []),
  ].map(url => String(url || '').trim()).filter(url => {
    try { return ['http:', 'https:'].includes(new URL(url).protocol); }
    catch { return false; }
  });
  return [...new Set(urls)].slice(0, 6);
}

function getPayloadImagePolicy(payload = {}) {
  return normalizeAgentImagePolicy(payload.imagePolicy || payload.h2ImageMode || loadAgentImageSettings().policy);
}

function describeImagePolicy(policy) {
  const normalized = normalizeAgentImagePolicy(policy);
  if (normalized === 'thumbnail-only') return '썸네일 1장만 생성하고 본문 H2 이미지는 만들지 않습니다.';
  if (normalized === 'odd-only') return '썸네일 1장과 홀수 번째 H2(1, 3, 5...) 이미지만 생성합니다.';
  if (normalized === 'even-only') return '썸네일 1장과 짝수 번째 H2(2, 4, 6...) 이미지만 생성합니다.';
  if (normalized === 'none') return '이미지를 생성하지 않고 글 HTML만 완성합니다.';
  return '썸네일 1장과 모든 H2 소제목 이미지를 생성합니다.';
}

function buildCodexArticleTask(payload = {}) {
  const topic = getTopic(payload);
  const references = getReferenceLines(payload);
  const platform = normalizePlatformName(payload.targetPlatform || payload.platform);
  const folderImageH2Titles = Array.isArray(payload.folderImageH2Titles)
    ? payload.folderImageH2Titles.map(title => String(title || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 12)
    : [];
  const sectionCount = folderImageH2Titles.length || Number(payload.sectionCount || 5);
  const minChars = payload.minChars ? Number(payload.minChars).toLocaleString() : 'enough';
  const maxChars = payload.maxChars ? Number(payload.maxChars).toLocaleString() : 'natural';
  const fixedHeadingBlock = folderImageH2Titles.length > 0
    ? `\n- 확정 H2 제목과 순서:\n${folderImageH2Titles.map((title, index) => `  ${index + 1}. ${title}`).join('\n')}\n- 위 H2를 정확히 사용하고 제목 변경, 순서 변경, H2 추가·삭제를 하지 않는다.`
    : '';

  return `Codex 작업실 지시서

목표:
- 아래 설정을 기준으로 발행 가능한 블로그 글 HTML을 만든다.
- 결과는 Orbit 앱에 다시 넣을 수 있도록 HTML만 깔끔하게 출력한다.

입력 설정:
- 핵심 키워드: ${payload.urlBasedGeneration === true ? '참고 URL의 실제 본문에서 주제와 제목을 추출한다. 원문을 읽을 수 없으면 추측해서 글을 만들지 않는다.' : topic || '(keyword empty)'}
- 플랫폼: ${platform}
- 글 유형: ${payload.contentMode || 'general'}
- 말투: ${payload.toneStyle || '친절한 존댓말'}
- H2 소제목 수: ${sectionCount}개 내외
${fixedHeadingBlock}
- 목표 길이: ${minChars}자 이상, ${maxChars}자 이하
- 참고 URL:
${references.length ? references.map((url, index) => `  ${index + 1}. ${url}`).join('\n') : '  없음'}

작업 방식:
1. 검색 의도와 독자 페르소나를 먼저 추론한다.
2. 초반 3문단은 독자가 바로 자기 상황이라고 느끼게 쓴다.
3. H2 구조는 독자가 확인해야 할 순서대로 배치한다.
4. 정책, 지원금, 가격, 일정처럼 변동 가능한 내용은 공식 확인 흐름을 넣는다.
5. 과장, 확정 수익, 루머, 출처 불명 수치, 자동 생성 티 나는 문장을 피한다.
6. 본문 중간에 체크리스트나 비교 표가 필요하면 HTML 표로 넣는다.
7. 마지막에는 독자가 다음 행동을 정할 수 있는 짧은 정리 문단을 넣는다.

출력 규칙:
- 설명하지 말고 최종 HTML만 출력한다.
- script, iframe, form, onclick, 추적 코드는 넣지 않는다.
- 아래 구조를 유지한다.

<article class="bgpt-wp-ready bgpt-codex-workshop">
  <h1>제목</h1>
  <p>도입 문단</p>
  <h2>소제목</h2>
  <p>본문</p>
  <h2>자주 묻는 질문</h2>
  <h3>질문</h3>
  <p>답변</p>
  <h2>마무리</h2>
  <p>정리 문단</p>
</article>`;
}

function buildCodexImageTask(payload = {}) {
  const topic = getTopic(payload);
  const platform = normalizePlatformName(payload.targetPlatform || payload.platform);
  const provider = normalizeAgentProviderId(state.activeAgentProvider);
  const agentLabel = agentProviderLabel(provider);
  const imagePolicy = getPayloadImagePolicy(payload);
  const thumbnailTextIncluded = payload.thumbnailTextIncluded !== false && payload.thumbnailIncludeText !== false;
  const references = getReferenceLines(payload);
  const imageCapabilityNote = provider === 'muse-code'
    ? '본문 작성 단계에서는 이미지 위치와 설명만 설계합니다. 본문을 완성하면 Orbit이 선택한 범위에 따라 Muse Code 구독으로 이미지를 요청합니다.'
    : '중요: Agent는 실제 이미지를 생성하지 않습니다. 실제 이미지는 Orbit 앱의 이미지 엔진/API(GPT Image, Gemini Image, Leonardo, Flow 등)로 별도 생성하고, Agent는 이미지 프롬프트/구도/alt/삽입 위치만 설계합니다.';

  return `${agentLabel} 이미지 작업 지시서

목표:
- 글 주제에 맞는 블로그 썸네일 또는 본문 이미지 방향을 설계한다.
- 가능하면 16:9 썸네일 1장과 H2별 이미지 아이디어를 함께 정리한다.
- ${imageCapabilityNote}

입력 설정:
- 핵심 키워드: ${payload.urlBasedGeneration === true ? '참고 URL을 바탕으로 완성된 글의 주제와 제목을 사용한다.' : topic || '(keyword empty)'}
- 플랫폼: ${platform}
- 이미지 생성 범위: ${describeImagePolicy(imagePolicy)}
- 썸네일 텍스트: ${thumbnailTextIncluded ? '포함 가능. 단, 짧은 한국어 제목형 문구만 사용' : '미포함. 썸네일에도 글자를 넣지 않음'}
- 소제목 이미지 텍스트: 항상 미포함. H2 이미지는 간판, 자막, 문구, 로고, 워터마크 없이 장면만 생성
- 참고 URL:
${references.length ? references.map((url, index) => `  ${index + 1}. ${url}`).join('\n') : '  없음'}

이미지 방향:
- 한국 생활정보/정책형 블로그에 어울리는 현실감 있는 장면
- 밝고 선명한 대비
- 제목을 얹을 수 있는 여백 확보
- 특정 브랜드 로고, 유명인 얼굴, 오해 가능한 공공기관 직인 표현 금지
- 썸네일 텍스트 미포함 또는 H2 이미지에서는 텍스트 없는 이미지로 생성하고 제목 영역만 비워둔다.

출력:
1. 선택한 이미지 생성 범위에 맞는 썸네일/H2 이미지 프롬프트
2. H2별 이미지 아이디어. 선택 범위 밖 H2는 "skip"으로 표시
3. 썸네일 문구 후보 3개. 썸네일 텍스트 미포함이면 빈 배열로 표시
4. 실제 생성에 사용할 추천 이미지 엔진
5. 실제 이미지 파일 생성, image_gen 호출, 외부 이미지 URL 삽입은 하지 않음`;
}

function ensureStyles() {
  if ($(STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .codex-workshop-entry {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 14px;
      align-items: center;
      margin: -4px 0 16px;
      padding: 14px 16px;
      border: 1px solid rgba(96, 165, 250, 0.34);
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(30, 64, 175, 0.28));
      box-shadow: 0 12px 34px rgba(15, 23, 42, 0.18);
    }
    .codex-workshop-entry h4 {
      margin: 0 0 4px;
      color: #f8fafc;
      font-size: 14px;
      font-weight: 900;
    }
    .codex-workshop-entry p {
      margin: 0;
      color: rgba(226, 232, 240, 0.74);
      font-size: 12px;
      line-height: 1.5;
    }
    .codex-workshop-status {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      margin-top: 8px;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 900;
      letter-spacing: 0;
      border: 1px solid transparent;
    }
    .codex-workshop-status.is-muted {
      color: #cbd5e1;
      background: rgba(148, 163, 184, 0.12);
      border-color: rgba(148, 163, 184, 0.2);
    }
    .codex-workshop-status.is-ready {
      color: #ccfbf1;
      background: rgba(20, 184, 166, 0.14);
      border-color: rgba(45, 212, 191, 0.28);
    }
    .codex-workshop-status.is-locked {
      color: #fed7aa;
      background: rgba(249, 115, 22, 0.12);
      border-color: rgba(251, 146, 60, 0.3);
    }
    .codex-workshop-btn {
      border: 0;
      border-radius: 12px;
      cursor: pointer;
      font-family: inherit;
      font-weight: 900;
      transition: transform 0.18s ease, box-shadow 0.18s ease, opacity 0.18s ease;
    }
    .codex-workshop-btn:hover {
      transform: translateY(-1px);
      opacity: 0.96;
    }
    .codex-workshop-primary {
      min-height: 46px;
      padding: 12px 18px;
      color: #082f49;
      background: linear-gradient(135deg, #93c5fd, #38bdf8);
      box-shadow: 0 10px 24px rgba(56, 189, 248, 0.24);
      white-space: nowrap;
    }
    .codex-workshop-modal {
      position: fixed;
      inset: 0;
      z-index: 100200;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: rgba(2, 6, 23, 0.78);
      backdrop-filter: blur(18px);
    }
    .codex-workshop-modal.is-open {
      display: flex;
    }
    .agent-install-modal {
      position: fixed;
      inset: 0;
      z-index: 100240;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: rgba(2, 6, 23, 0.62);
      backdrop-filter: blur(8px);
    }
    .agent-install-modal.is-open {
      display: flex;
    }
    .agent-install-shell {
      width: min(620px, calc(100vw - 48px));
      border-radius: 18px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: linear-gradient(145deg, rgba(15, 23, 42, 0.98), rgba(30, 41, 59, 0.98));
      box-shadow: 0 24px 70px rgba(2, 6, 23, 0.45);
      overflow: hidden;
    }
    .agent-install-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 18px 20px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
    }
    .agent-install-head strong {
      display: block;
      color: #f8fafc;
      font-size: 17px;
      font-weight: 950;
    }
    .agent-install-head span {
      display: block;
      margin-top: 4px;
      color: rgba(203, 213, 225, 0.72);
      font-size: 12px;
    }
    .agent-install-body {
      display: grid;
      gap: 12px;
      padding: 18px 20px 20px;
    }
    .agent-install-status {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 44px;
      padding: 12px 14px;
      border-radius: 12px;
      color: #bfdbfe;
      background: rgba(59, 130, 246, 0.1);
      border: 1px solid rgba(59, 130, 246, 0.24);
      font-size: 13px;
      font-weight: 850;
    }
    .agent-install-status.is-success {
      color: #bbf7d0;
      background: rgba(6, 78, 59, 0.22);
      border-color: rgba(52, 211, 153, 0.34);
    }
    .agent-install-status.is-error {
      color: #fecaca;
      background: rgba(127, 29, 29, 0.2);
      border-color: rgba(248, 113, 113, 0.32);
    }
    .agent-install-spinner {
      width: 18px;
      height: 18px;
      flex: 0 0 auto;
      border-radius: 999px;
      border: 2px solid rgba(191, 219, 254, 0.26);
      border-top-color: #67e8f9;
      animation: agentInstallSpin 0.8s linear infinite;
    }
    .agent-install-status.is-success .agent-install-spinner,
    .agent-install-status.is-error .agent-install-spinner {
      display: none;
    }
    .agent-install-output {
      max-height: 230px;
      overflow: auto;
      margin: 0;
      padding: 12px;
      border-radius: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      color: rgba(226, 232, 240, 0.78);
      background: rgba(2, 6, 23, 0.48);
      border: 1px solid rgba(148, 163, 184, 0.12);
      font-size: 11px;
      line-height: 1.55;
    }
    .agent-install-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .agent-install-actions button {
      min-height: 36px;
      padding: 8px 14px;
      border: 0;
      border-radius: 10px;
      cursor: pointer;
      color: #082f49;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      font-size: 12px;
      font-weight: 900;
    }
    @keyframes agentInstallSpin {
      to { transform: rotate(360deg); }
    }
    .codex-workshop-shell {
      width: min(1180px, 96vw);
      max-height: 92vh;
      overflow: hidden;
      border-radius: 20px;
      background: #0f172a;
      border: 1px solid rgba(148, 163, 184, 0.24);
      box-shadow: 0 26px 80px rgba(0, 0, 0, 0.55);
      color: #e2e8f0;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
    }
    .codex-workshop-head {
      display: flex;
      justify-content: space-between;
      gap: 16px;
      padding: 22px 24px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.18);
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.14), rgba(99, 102, 241, 0.1));
    }
    .codex-workshop-head h3 {
      margin: 0;
      color: #f8fafc;
      font-size: 22px;
      line-height: 1.25;
      font-weight: 950;
      letter-spacing: 0;
    }
    .codex-workshop-head p {
      margin: 8px 0 0;
      color: rgba(226, 232, 240, 0.74);
      font-size: 13px;
      line-height: 1.55;
    }
    .codex-workshop-close {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      color: #e2e8f0;
      background: rgba(15, 23, 42, 0.9);
      cursor: pointer;
      font-size: 18px;
      font-weight: 900;
    }
    .codex-workshop-body {
      overflow: auto;
      padding: 20px 24px 24px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(320px, 0.72fr);
      gap: 18px;
    }
    .codex-workshop-panel {
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.72);
      padding: 16px;
    }
    .codex-workshop-panel h4 {
      margin: 0 0 10px;
      color: #f8fafc;
      font-size: 14px;
      font-weight: 900;
    }
    .codex-workshop-actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .codex-workshop-secondary {
      min-height: 40px;
      padding: 10px 14px;
      color: #e2e8f0;
      background: rgba(51, 65, 85, 0.86);
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .codex-workshop-success {
      min-height: 42px;
      padding: 11px 16px;
      color: #082f49;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      box-shadow: 0 10px 24px rgba(6, 182, 212, 0.22);
    }
    .codex-workshop-textarea {
      width: 100%;
      min-height: 210px;
      resize: vertical;
      box-sizing: border-box;
      padding: 14px;
      border-radius: 12px;
      border: 1px solid rgba(148, 163, 184, 0.2);
      background: rgba(2, 6, 23, 0.68);
      color: #e2e8f0;
      font-family: Consolas, 'Courier New', monospace;
      font-size: 12px;
      line-height: 1.55;
      outline: none;
    }
    .codex-workshop-textarea:focus {
      border-color: rgba(56, 189, 248, 0.58);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.12);
    }
    .codex-workshop-paste {
      min-height: 470px;
      font-family: 'Pretendard', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px;
    }
    .codex-workshop-note {
      margin-top: 12px;
      padding: 12px;
      border-radius: 12px;
      background: rgba(59, 130, 246, 0.09);
      border: 1px solid rgba(59, 130, 246, 0.22);
      color: rgba(191, 219, 254, 0.9);
      font-size: 12px;
      line-height: 1.55;
    }
    .codex-workshop-agent-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      margin-top: 10px;
    }
    .codex-workshop-agent-card {
      min-height: 84px;
      padding: 12px;
      border-radius: 12px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      background: rgba(2, 6, 23, 0.32);
    }
    .codex-workshop-agent-card strong {
      display: block;
      color: #f8fafc;
      font-size: 13px;
      margin-bottom: 4px;
    }
    .codex-workshop-agent-card span {
      display: block;
      color: rgba(226, 232, 240, 0.72);
      font-size: 12px;
      line-height: 1.45;
    }
    .codex-workshop-code {
      min-height: 80px;
      font-family: Consolas, 'Courier New', monospace;
      font-size: 12px;
    }
    .codex-workshop-select {
      width: 100%;
      min-height: 42px;
      box-sizing: border-box;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(2, 6, 23, 0.68);
      color: #e2e8f0;
      font-family: inherit;
      font-size: 13px;
      outline: none;
    }
    .codex-workshop-select:focus {
      border-color: rgba(56, 189, 248, 0.58);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.12);
    }
    .agent-mode-settings {
      margin: 0 0 24px;
      width: 100%;
      box-sizing: border-box;
      padding: 24px;
      border-radius: 16px;
      border: 1px solid rgba(56, 189, 248, 0.2);
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(30, 41, 59, 0.82));
      box-shadow: 0 18px 42px rgba(2, 6, 23, 0.18);
      color: #e2e8f0;
    }
    .agent-mode-settings-compact {
      margin: 0 0 16px;
      padding: 16px 18px;
      border-radius: 14px;
      box-shadow: none;
    }
    .agent-mode-settings-compact #apiExecutionPanel {
      display: none !important;
    }
    .agent-mode-settings-compact .agent-mode-summary {
      margin: 10px 0 0;
    }
    .agent-mode-settings-compact .agent-mode-mode-switch {
      max-width: 420px;
      margin: 12px 0 0;
    }
    .agent-mode-settings-compact #agentExecutionPanel {
      margin-top: 14px;
    }
    .agent-mode-settings-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      margin-bottom: 14px;
    }
    .agent-mode-eyebrow {
      color: #67e8f9;
      font-size: 12px;
      font-weight: 900;
      letter-spacing: 0;
      margin-bottom: 4px;
    }
    .agent-mode-settings h3 {
      margin: 0;
      color: #f8fafc;
      font-size: 18px;
      font-weight: 900;
    }
    .agent-mode-settings p,
    .agent-mode-profile-box span,
    .agent-mode-footnote {
      margin: 6px 0 0;
      color: rgba(226, 232, 240, 0.68);
      font-size: 12px;
      line-height: 1.55;
    }
    .agent-mode-pill {
      display: inline-flex;
      align-items: center;
      min-height: 28px;
      padding: 6px 10px;
      border-radius: 999px;
      white-space: nowrap;
      color: #dbeafe;
      background: rgba(59, 130, 246, 0.12);
      border: 1px solid rgba(59, 130, 246, 0.24);
      font-size: 12px;
      font-weight: 900;
    }
    .agent-mode-pill.is-ready {
      color: #bbf7d0;
      background: rgba(34, 197, 94, 0.12);
      border-color: rgba(34, 197, 94, 0.28);
    }
    .agent-mode-pill.is-locked {
      color: #fed7aa;
      background: rgba(249, 115, 22, 0.12);
      border-color: rgba(249, 115, 22, 0.26);
    }
    .agent-mode-summary {
      margin-bottom: 12px;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(2, 6, 23, 0.34);
      color: rgba(226, 232, 240, 0.82);
      font-size: 12px;
      font-weight: 700;
    }
    .agent-mode-mode-switch,
    .agent-provider-tabs {
      flex-wrap: wrap;
      display: flex;
      gap: 8px;
      padding: 4px;
      margin: 14px 0;
      border-radius: 12px;
      background: rgba(2, 6, 23, 0.36);
      border: 1px solid rgba(148, 163, 184, 0.14);
    }
    .agent-mode-choice,
    .agent-provider-tab {
      flex: 1;
      min-height: 40px;
      border: 0;
      border-radius: 9px;
      cursor: pointer;
      color: rgba(226, 232, 240, 0.72);
      background: transparent;
      font-size: 13px;
      font-weight: 900;
    }
    .agent-mode-choice.is-active,
    .agent-provider-tab.is-active {
      color: #082f49;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      box-shadow: 0 8px 22px rgba(6, 182, 212, 0.18);
    }
    .agent-mode-dual-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      align-items: start;
    }
    .agent-mode-dual-grid.is-agent-mode,
    .agent-mode-dual-grid.is-api-mode {
      grid-template-columns: minmax(0, 1fr);
    }
    .agent-mode-dual-grid.is-agent-mode .agent-mode-execution-panel,
    .agent-mode-dual-grid.is-api-mode .agent-mode-execution-panel {
      grid-column: 1 / -1;
    }
    .agent-mode-execution-panel {
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 16px;
      background: rgba(2, 6, 23, 0.24);
      padding: 18px;
      transition: opacity 0.2s ease, filter 0.2s ease;
    }
    .agent-mode-execution-panel.is-disabled {
      opacity: 0.45;
      filter: grayscale(0.35);
    }
    .agent-mode-panel-title {
      margin-bottom: 12px;
    }
    .agent-mode-panel-title strong {
      display: block;
      color: #f8fafc;
      font-size: 14px;
      margin-bottom: 4px;
    }
    .agent-mode-panel-title span {
      color: rgba(226, 232, 240, 0.64);
      font-size: 12px;
      line-height: 1.5;
    }
    .agent-mode-tool-row,
    .agent-mode-usage-grid,
    .agent-mode-control-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .agent-mode-tool-row {
      grid-template-columns: repeat(2, minmax(180px, 240px));
      margin-bottom: 14px;
    }
    .agent-mode-mini-card {
      padding: 12px;
      border-radius: 12px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(2, 6, 23, 0.28);
    }
    .agent-mode-mini-card strong,
    .agent-mode-profile-box strong,
    .agent-mode-usage-head strong {
      display: block;
      color: #f8fafc;
      font-size: 13px;
      margin-bottom: 4px;
    }
    .agent-mode-mini-card span {
      color: rgba(226, 232, 240, 0.72);
      font-size: 12px;
    }
    .agent-mode-usage-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      margin: 16px 0 10px;
    }
    .agent-mode-usage-head span {
      color: rgba(186, 230, 253, 0.86);
      font-size: 12px;
      font-weight: 800;
    }
    .agent-mode-control-grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      margin-top: 12px;
    }
    .agent-mode-control-grid label {
      display: grid;
      gap: 6px;
      color: rgba(226, 232, 240, 0.72);
      font-size: 12px;
      font-weight: 800;
    }
    .agent-mode-control-grid input,
    .agent-mode-control-grid select {
      width: 100%;
      min-height: 38px;
      box-sizing: border-box;
      padding: 8px 10px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(2, 6, 23, 0.62);
      color: #e2e8f0;
      outline: none;
    }
    .agent-mode-provider-list {
      display: grid;
      gap: 10px;
      margin-top: 12px;
    }
    .agent-connect-line { font-size: 15px; font-weight: 800; }
    .agent-connect-line.is-ok { color: #86efac; }
    .agent-connect-line.is-warn { color: #fcd34d; }
    .agent-connect-line.is-bad { color: #fca5a5; }
    .agent-connect-line.is-muted { color: rgba(226,232,240,0.7); }
    .agent-connect-row { margin: 12px 0 6px; }
    .agent-connect-row .agent-mode-primary-action { min-width: 160px; font-size: 15px; padding: 12px 22px; }
    .agent-connect-progress { min-height: 20px; margin-bottom: 8px; font-size: 13px; color: rgba(226,232,240,0.85); }
    .agent-connect-progress.is-error { color: #fca5a5; }
    .agent-connect-progress.is-success { color: #86efac; }
    details.agent-mode-more, details.agent-mode-help { margin-top: 10px; }
    details.agent-mode-more > summary, details.agent-mode-help > summary { cursor: pointer; font-size: 13px; font-weight: 700; color: rgba(191,219,254,0.95); padding: 6px 0; }
    .agent-mode-provider-card {
      padding: 18px;
      border-radius: 16px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(15, 23, 42, 0.46);
    }
    .agent-mode-provider-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
    }
    .agent-mode-provider-top strong {
      display: block;
      color: #f8fafc;
      font-size: 15px;
      margin-bottom: 4px;
    }
    .agent-mode-provider-top span,
    .agent-mode-plan-grid span {
      color: rgba(226, 232, 240, 0.68);
      font-size: 12px;
      line-height: 1.45;
    }
    .agent-mode-provider-layout {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 248px;
      gap: 18px;
      align-items: start;
    }
    .agent-mode-provider-main {
      min-width: 0;
    }
    .agent-mode-plan-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    .agent-mode-plan-grid > div {
      min-height: 72px;
      padding: 12px;
      border-radius: 12px;
      background: rgba(2, 6, 23, 0.28);
      border: 1px solid rgba(148, 163, 184, 0.12);
    }
    .agent-mode-plan-grid strong {
      display: block;
      color: #f8fafc;
      font-size: 12px;
      margin-bottom: 3px;
    }
    .agent-mode-measure {
      display: grid;
      gap: 10px;
      margin: 12px 0 0;
      padding: 14px;
      border-radius: 14px;
      background: rgba(2, 6, 23, 0.22);
      border: 1px solid rgba(148, 163, 184, 0.1);
    }
    .agent-mode-gauge {
      height: 9px;
      border-radius: 999px;
      overflow: hidden;
      background: rgba(15, 23, 42, 0.88);
      border: 1px solid rgba(148, 163, 184, 0.1);
    }
    .agent-mode-gauge span {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: linear-gradient(90deg, #22c55e, #38bdf8);
    }
    .agent-mode-gauge.is-unknown span {
      width: 100% !important;
      background: repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.3) 0 8px, rgba(71, 85, 105, 0.3) 8px 16px);
    }
    .agent-mode-measure p {
      margin: 0;
      color: rgba(226, 232, 240, 0.66);
      font-size: 12px;
      line-height: 1.5;
    }
    .agent-mode-action-panel {
      display: grid;
      gap: 10px;
      padding: 14px;
      border-radius: 14px;
      background: rgba(2, 6, 23, 0.26);
      border: 1px solid rgba(148, 163, 184, 0.14);
    }
    .agent-mode-readiness {
      display: grid;
      gap: 12px;
      margin: 16px 0 12px;
      padding: 16px 0 0;
      border-top: 1px solid rgba(148, 163, 184, 0.18);
    }
    .agent-mode-readiness-head,
    .agent-mode-readiness-actions {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .agent-mode-readiness-head strong {
      display: block;
      color: #f8fafc;
      font-size: 14px;
      margin-bottom: 4px;
    }
    .agent-mode-readiness-head span,
    .agent-mode-readiness-actions > span {
      color: rgba(226, 232, 240, 0.66);
      font-size: 12px;
      line-height: 1.45;
    }
    .agent-mode-readiness-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .agent-mode-readiness-item {
      display: grid;
      grid-template-columns: 24px minmax(0, 1fr);
      gap: 8px;
      min-height: 70px;
      padding: 10px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 10px;
      background: rgba(2, 6, 23, 0.2);
    }
    .agent-mode-readiness-item.is-ready { border-color: rgba(34, 197, 94, 0.35); }
    .agent-mode-readiness-item.is-blocked { border-color: rgba(248, 113, 113, 0.4); }
    .agent-mode-readiness-item.is-pending { border-color: rgba(251, 191, 36, 0.32); }
    .agent-mode-readiness-icon {
      width: 22px;
      height: 22px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 50%;
      background: rgba(148, 163, 184, 0.15);
      color: #e2e8f0;
      font-size: 12px;
      font-weight: 900;
    }
    .agent-mode-readiness-item.is-ready .agent-mode-readiness-icon { background: rgba(34, 197, 94, 0.18); color: #86efac; }
    .agent-mode-readiness-item.is-blocked .agent-mode-readiness-icon { background: rgba(248, 113, 113, 0.16); color: #fecaca; }
    .agent-mode-readiness-item strong {
      display: block;
      color: #f8fafc;
      font-size: 12px;
      margin-bottom: 3px;
    }
    .agent-mode-readiness-item span:not(.agent-mode-readiness-icon) {
      display: block;
      color: rgba(226, 232, 240, 0.64);
      font-size: 11px;
      line-height: 1.42;
      word-break: break-word;
    }
    .agent-mode-readiness-actions > div {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
    }
    .agent-mode-readiness-actions button {
      min-height: 34px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(51, 65, 85, 0.68);
      color: #e2e8f0;
      cursor: pointer;
      font-size: 11px;
      font-weight: 800;
    }
    .agent-mode-readiness-actions .agent-mode-primary-action {
      color: #082f49;
      border-color: transparent;
      background: linear-gradient(135deg, #fde68a, #f59e0b);
    }
    .agent-mode-action-panel > strong {
      color: #f8fafc;
      font-size: 13px;
      font-weight: 900;
    }
    .agent-mode-action-panel button {
      width: 100%;
      min-height: 38px;
      padding: 9px 12px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      cursor: pointer;
      color: #e2e8f0;
      background: rgba(51, 65, 85, 0.72);
      font-size: 12px;
      font-weight: 900;
      text-align: center;
    }
    .agent-mode-action-panel .agent-mode-primary-action {
      color: #082f49;
      border-color: transparent;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      box-shadow: 0 8px 18px rgba(6, 182, 212, 0.14);
    }
    .agent-mode-link-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      padding-top: 4px;
      border-top: 1px solid rgba(148, 163, 184, 0.12);
    }
    .agent-mode-link-grid button {
      min-height: 34px;
      padding: 7px 8px;
      font-size: 11px;
      background: rgba(15, 23, 42, 0.58);
    }
    .agent-image-policy-panel {
      display: grid;
      gap: 12px;
      margin-top: 14px;
      padding: 14px;
      border-radius: 14px;
      background: rgba(2, 6, 23, 0.24);
      border: 1px solid rgba(56, 189, 248, 0.18);
    }
    .agent-image-policy-panel.is-disabled {
      opacity: 0.72;
    }
    .agent-image-policy-head,
    .agent-thumb-text-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .agent-image-policy-head strong,
    .agent-thumb-text-row strong {
      display: block;
      color: #f8fafc;
      font-size: 13px;
      font-weight: 900;
      margin-bottom: 4px;
    }
    .agent-image-policy-head span,
    .agent-thumb-text-row span,
    .agent-image-policy-grid button span {
      display: block;
      color: rgba(226, 232, 240, 0.66);
      font-size: 12px;
      line-height: 1.45;
    }
    .agent-image-policy-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 8px;
    }
    .agent-image-policy-grid button,
    .agent-thumb-text-toggle button {
      min-height: 54px;
      padding: 10px;
      border-radius: 11px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      cursor: pointer;
      text-align: left;
      color: rgba(226, 232, 240, 0.78);
      background: rgba(15, 23, 42, 0.58);
      font-family: inherit;
    }
    .agent-image-policy-grid button strong {
      display: block;
      color: #e2e8f0;
      font-size: 12px;
      font-weight: 900;
      margin-bottom: 4px;
    }
    .agent-image-policy-grid button.is-active,
    .agent-thumb-text-toggle button.is-active {
      color: #082f49;
      border-color: transparent;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      box-shadow: 0 8px 18px rgba(6, 182, 212, 0.14);
    }
    .agent-image-policy-grid button.is-active strong,
    .agent-image-policy-grid button.is-active span,
    .agent-thumb-text-toggle button.is-active {
      color: #082f49;
    }
    .agent-image-policy-grid button:disabled,
    .agent-thumb-text-toggle button:disabled {
      cursor: not-allowed;
      opacity: 0.58;
    }
    .agent-thumb-text-toggle {
      display: grid;
      grid-template-columns: repeat(2, minmax(76px, 1fr));
      gap: 8px;
      min-width: 170px;
    }
    .agent-thumb-text-toggle button {
      min-height: 38px;
      text-align: center;
      font-weight: 900;
    }
    .agent-mode-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 12px;
    }
    .agent-mode-actions button {
      min-height: 36px;
      padding: 8px 12px;
      border: 0;
      border-radius: 10px;
      cursor: pointer;
      color: #082f49;
      background: linear-gradient(135deg, #bae6fd, #67e8f9);
      font-size: 12px;
      font-weight: 900;
    }
    .agent-mode-actions button:nth-child(2n) {
      color: #e2e8f0;
      background: rgba(51, 65, 85, 0.86);
      border: 1px solid rgba(148, 163, 184, 0.18);
    }
    .agent-mode-actions button:disabled,
    .agent-mode-choice:disabled,
    .agent-provider-tab:disabled {
      opacity: 0.45;
      cursor: not-allowed;
      filter: grayscale(0.35);
    }
    .agent-mode-maintenance-actions {
      display: flex;
      justify-content: flex-end;
      margin-top: 14px;
    }
    .agent-mode-maintenance-actions button {
      min-height: 34px;
      padding: 7px 11px;
      border-radius: 9px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      color: rgba(226, 232, 240, 0.76);
      background: rgba(15, 23, 42, 0.5);
      font-size: 11px;
      font-weight: 800;
      cursor: pointer;
    }
    .agent-mode-profile-box {
      margin-top: 16px;
      padding: 14px;
      border-radius: 14px;
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(2, 6, 23, 0.24);
    }
    .agent-mode-profile-box select {
      margin-top: 12px;
    }
    .agent-mode-profile-box textarea {
      margin-top: 12px;
      min-height: 74px;
    }
    .agent-mode-footnote {
      margin-top: 12px;
    }
    @media (max-width: 900px) {
      .codex-workshop-entry,
      .codex-workshop-body,
      .codex-workshop-agent-grid,
      .agent-mode-dual-grid,
      .agent-mode-tool-row,
      .agent-mode-usage-grid,
      .agent-mode-control-grid,
      .agent-mode-provider-layout,
      .agent-mode-plan-grid,
      .agent-mode-readiness-grid,
      .agent-image-policy-grid {
        grid-template-columns: 1fr;
      }
      .agent-mode-settings-head,
      .agent-mode-usage-head,
      .agent-mode-readiness-head,
      .agent-mode-readiness-actions,
      .agent-image-policy-head,
      .agent-thumb-text-row {
        align-items: stretch;
        flex-direction: column;
      }
      .codex-workshop-primary {
        width: 100%;
      }
      .codex-workshop-paste {
        min-height: 280px;
      }
    }
  `;
  document.head.appendChild(style);
}

function ensureEntryButton() {
  $(ENTRY_ID)?.remove();
  return;

  if ($(ENTRY_ID)) return;

  const publishBtn = $('publishBtn');
  const actionRow = publishBtn?.parentElement;
  if (!actionRow) return;

  const entry = document.createElement('div');
  entry.id = ENTRY_ID;
  entry.className = 'codex-workshop-entry';
  entry.innerHTML = `
    <div>
      <h4>Max Agent Mode</h4>
      <p>3개월 이상 코드는 Codex/Claude 구독 계정 작업실을 열고, 1개월 코드는 기존 API 키 생성 흐름을 유지합니다.</p>
      <div id="${ENTRY_STATUS_ID}" class="codex-workshop-status is-muted">라이선스 상태 확인 중...</div>
    </div>
    <button type="button" class="codex-workshop-btn codex-workshop-primary" id="openCodexWorkshopBtn">상태 확인 중</button>
  `;

  actionRow.insertAdjacentElement('afterend', entry);
  $('openCodexWorkshopBtn')?.addEventListener('click', openCodexWorkshopPanel);
  loadAgentModeStatus(true);
}

function ensureModal() {
  if ($(MODAL_ID)) return $(MODAL_ID);

  const modal = document.createElement('div');
  modal.id = MODAL_ID;
  modal.className = 'codex-workshop-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = `
    <div class="codex-workshop-shell">
      <div class="codex-workshop-head">
        <div>
          <h3 id="codexWorkshopTitle">Agent 작업실</h3>
          <p id="codexWorkshopSubtitle">선택한 Agent가 글 구조, 이미지 방향, 품질 기준을 한 번에 이해하도록 현재 앱 설정을 작업 단위로 정리합니다.</p>
        </div>
        <button type="button" class="codex-workshop-close" id="closeCodexWorkshopBtn" aria-label="닫기">X</button>
      </div>
      <div class="codex-workshop-body">
        <div style="display:grid;gap:16px;">
          <section class="codex-workshop-panel">
            <h4>1. 글 작업지시서</h4>
            <div class="codex-workshop-actions">
              <button type="button" class="codex-workshop-btn codex-workshop-success" id="copyCodexArticleTaskBtn">글 지시서 복사</button>
            </div>
            <textarea id="codexArticleTask" class="codex-workshop-textarea" readonly></textarea>
          </section>
          <section class="codex-workshop-panel">
            <h4>2. 이미지 작업지시서</h4>
            <div class="codex-workshop-actions">
              <button type="button" class="codex-workshop-btn codex-workshop-secondary" id="copyCodexImageTaskBtn">이미지 지시서 복사</button>
            </div>
            <textarea id="codexImageTask" class="codex-workshop-textarea" readonly></textarea>
          </section>
        </div>
        <div style="display:grid;gap:16px;">
          <section class="codex-workshop-panel">
            <h4>Max Agent 계정</h4>
            <div id="${AGENT_STATUS_ID}" class="codex-workshop-note">Agent Mode 상태를 확인 중입니다.</div>
            <select id="${AGENT_PROFILE_SELECT_ID}" class="codex-workshop-select" style="display:none;">
              <option value="">계정 준비 중</option>
            </select>
            <div class="codex-workshop-actions" style="margin-top:12px;">
              <button type="button" class="codex-workshop-btn codex-workshop-secondary" id="startCodexAgentLoginBtn">로그인 창 열기</button>
              <button type="button" class="codex-workshop-btn codex-workshop-success" id="${RUN_AGENT_JOB_BTN_ID}">선택 Agent로 생성</button>
            </div>
            <textarea id="${AGENT_LOGIN_COMMAND_ID}" class="codex-workshop-textarea codex-workshop-code" style="display:none;" readonly></textarea>
            <div id="${AGENT_RUN_STATUS_ID}" class="codex-workshop-note" style="display:none;"></div>
          </section>
          <section class="codex-workshop-panel">
            <h4>3. Codex 산출물 적용</h4>
            <textarea id="codexResultPaste" class="codex-workshop-textarea codex-workshop-paste" placeholder="Codex가 만든 최종 HTML을 여기에 붙여넣으세요."></textarea>
            <div class="codex-workshop-actions" style="margin-top:12px;margin-bottom:0;">
              <button type="button" class="codex-workshop-btn codex-workshop-success" id="applyCodexResultBtn">미리보기로 적용</button>
              <button type="button" class="codex-workshop-btn codex-workshop-secondary" id="clearCodexResultBtn">내용 비우기</button>
            </div>
          </section>
          <section class="codex-workshop-panel">
            <h4>운영 설계</h4>
            <div class="codex-workshop-note">
              다음 단계에서는 Codex CLI 또는 Codex app-server를 Electron 백엔드에 연결해 작업지시서 생성 후 산출물 파일을 자동으로 회수하는 구조로 확장할 수 있습니다.
            </div>
          </section>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  $('closeCodexWorkshopBtn')?.addEventListener('click', closeCodexWorkshopPanel);
  $('copyCodexArticleTaskBtn')?.addEventListener('click', () => copyText(state.articleTask, '글 작업지시서'));
  $('copyCodexImageTaskBtn')?.addEventListener('click', () => copyText(state.imageTask, '이미지 작업지시서'));
  $('applyCodexResultBtn')?.addEventListener('click', applyCodexResult);
  $('clearCodexResultBtn')?.addEventListener('click', () => { const el = $('codexResultPaste'); if (el) el.value = ''; });
  $('startCodexAgentLoginBtn')?.addEventListener('click', () => startAgentLogin(
    state.activeAgentProvider,
    $(AGENT_PROFILE_SELECT_ID)?.value?.trim() || '',
  ));
  $('codexAgentProfileSelect')?.addEventListener('change', () => {
    const selectedProfileId = $(AGENT_PROFILE_SELECT_ID)?.value?.trim() || '';
    if (selectedProfileId) {
      setActiveAgentProfile(state.activeAgentProvider, selectedProfileId);
      syncAgentProfileSelectValues(state.activeAgentProvider, selectedProfileId);
      const command = state.agentStatus?.profiles?.find((profile) => profile.id === selectedProfileId)?.loginCommand || '';
      const modalCommandEl = $(AGENT_LOGIN_COMMAND_ID);
      if (modalCommandEl && command) {
        modalCommandEl.value = command;
      }
    }
  });
  $(RUN_AGENT_JOB_BTN_ID)?.addEventListener('click', runAgentJobFromModal);
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeCodexWorkshopPanel();
  });

  return modal;
}

function renderToolStatus(tool, label) {
  if (!tool) return `${label}: 확인 전`;
  if (tool.installed && tool.usable === false) return tool.delayed ? `${label}: 확인 지연` : `${label}: 실행 권한 확인 필요`;
  if (tool.installed) return `${label}: 설치됨`;
  return `${label}: 미감지`;
}

function renderProfileSummary(profiles = []) {
  if (!profiles.length) {
    return '<span>아직 로그인 계정이 없습니다. 로그인 창 열기를 먼저 눌러주세요.</span>';
  }

  return profiles
    .map((profile) => `<span>${escapeHtml(profile.label)} · ${escapeHtml(profile.provider)} · ${escapeHtml(getProviderLoginLabel(profile.provider, profile))}</span>`)
    .join('');
}

function renderAgentProfileSelect() {
  const select = $(AGENT_PROFILE_SELECT_ID);
  if (!select) return;

  const profiles = (Array.isArray(state.agentStatus?.profiles) ? state.agentStatus.profiles : [])
    .filter((profile) => profile.provider === state.activeAgentProvider);
  const previous = select.value;

  if (!profiles.length) {
    writeIfChanged(select, `<option value="">${agentProviderLabel(state.activeAgentProvider)} 계정 준비 중</option>`);
    select.disabled = true;
    return;
  }

  select.disabled = false;
  writeIfChanged(select, profiles
    .map((profile) => {
      // v3.8.274: 이메일만 표시 (사용자 헷갈림 방지)
      const label = buildAgentSelectLabel(profile);
      return `<option value="${escapeHtml(profile.id)}">${escapeHtml(label)}</option>`;
    })
    .join(''));

  if (previous && profiles.some((profile) => profile.id === previous)) {
    select.value = previous;
    syncAgentProfileSelectValues(state.activeAgentProvider, previous);
    return;
  }

  const activeProfile = getActiveAgentProfile(state.activeAgentProvider);
  if (activeProfile && profiles.some((profile) => profile.id === activeProfile.id)) {
    select.value = activeProfile.id;
    syncAgentProfileSelectValues(state.activeAgentProvider, activeProfile.id);
  }
}

function getSelectedAgentProfile() {
  const profiles = Array.isArray(state.agentStatus?.profiles) ? state.agentStatus.profiles : [];
  const provider = state.activeAgentProvider || 'codex';
  const uiProfile = getSelectedProfileByUi(provider);
  if (uiProfile) return uiProfile;

  const activeProfile = getActiveAgentProfile(provider);
  if (activeProfile) return activeProfile;

  return profiles.find((profile) => profile.provider === provider) || null;
}

function setAgentRunStatus(message, type = 'info') {
  const el = $(AGENT_RUN_STATUS_ID);
  if (!el) return;
  el.style.display = message ? 'block' : 'none';
  el.style.borderColor = type === 'error' ? 'rgba(248, 113, 113, 0.35)' : 'rgba(59, 130, 246, 0.22)';
  el.style.background = type === 'error' ? 'rgba(127, 29, 29, 0.18)' : 'rgba(59, 130, 246, 0.09)';
  el.style.color = type === 'error' ? '#fecaca' : 'rgba(191, 219, 254, 0.9)';
  el.textContent = message || '';
}

function renderAgentStatusPanel() {
  const panel = $(AGENT_STATUS_ID);
  if (!panel) return;

  const status = state.agentStatus;
  if (!status) {
    writeIfChanged(panel, 'Agent Mode 상태를 확인 중입니다.');
    return;
  }

  // v3.8.612: 제공자 표를 돌며 감지 결과를 그린다 (손으로 두 줄 적어 두면 세 번째가 안 보인다)
  const toolLines = AGENT_PROVIDER_IDS.map((id) =>
    renderToolStatus(status.tools?.[id], AGENT_PROVIDER_META[id]?.label || id));
  const modeLabel = isMaxAgentAllowed(status) ? 'Max Agent Mode' : 'API 키 모드';
  const modeClass = isMaxAgentAllowed(status) ? 'is-ready' : 'is-locked';

  writeIfChanged(panel, `
    <div class="codex-workshop-status ${modeClass}" style="margin-top:0;">${escapeHtml(modeLabel)}</div>
    <div class="codex-workshop-agent-grid">
      <div class="codex-workshop-agent-card">
        <strong>라이선스</strong>
        <span>현재: ${escapeHtml(status.currentName || '확인 실패')}</span>
        <span>Max 기준: ${escapeHtml(status.requiredName || '스탠다드 (3개월)')}</span>
      </div>
      <div class="codex-workshop-agent-card">
        <strong>도구 감지</strong>
        ${toolLines.map((line) => `<span>${escapeHtml(line)}</span>`).join('')}
      </div>
    </div>
  `);
  renderAgentProfileSelect();
}

async function createAgentProfile(provider, options = {}) {
  const status = await loadAgentModeStatus(true);
  if (!isMaxAgentAllowed(status)) {
    alert(status?.message || 'Max Agent Mode는 3개월 이상 코드에서 사용할 수 있습니다.');
    return null;
  }

  const api = getBridgeApi();
  try {
    const payload = {
      provider,
      authMode: 'subscription',
      label: `${agentProviderLabel(provider)} 구독 계정`,
      // Default is this PC's login; a separate isolated folder only when "advanced" asks for it.
      ...(options.isolated === true ? { isolated: true } : {}),
    };
    const result = typeof api?.createAgentProfile === 'function'
      ? await api.createAgentProfile(payload)
      : await api?.invoke?.('agent-mode:create-profile', payload);

    if (!result?.ok) {
      alert(result?.error || 'Agent 계정 준비에 실패했습니다.');
      return null;
    }

    state.agentStatus = {
      ...status,
      profiles: result.profiles || status.profiles || [],
    };
    renderEntryStatus();
    renderAgentStatusPanel();
    renderAgentSettingsSection();

    const commandEl = $(AGENT_LOGIN_COMMAND_ID);
    if (commandEl) commandEl.value = result.profile?.loginCommand || '';
    const select = $(AGENT_PROFILE_SELECT_ID);
    if (select && result.profile?.id) select.value = result.profile.id;
    const settingsCommandEl = $('agentModeSettingsLoginCommand');
    if (settingsCommandEl) settingsCommandEl.value = result.profile?.loginCommand || '';
    const settingsSelect = $('agentModeSettingsProfileSelect');
    if (settingsSelect && result.profile?.id) {
      setActiveAgentProfile(provider, result.profile.id);
      settingsSelect.value = result.profile.id;
      renderSettingsProfileSelect();
    }
    const modalSelect = $(AGENT_PROFILE_SELECT_ID);
    if (modalSelect && result.profile?.id) {
      setActiveAgentProfile(provider, result.profile.id);
      modalSelect.value = result.profile.id;
      renderAgentProfileSelect();
    }
    setSettingsStatus(`${agentProviderLabel(provider)} 계정 준비가 끝났습니다. 로그인 창에서 구독 계정으로 로그인하세요.`);
    addLog(`${agentProviderLabel(provider)} 계정 준비가 끝났습니다. 로그인 창에서 공식 로그인을 진행하세요.`, 'success');
    return result.profile || null;
  } catch (error) {
    console.error('[CODEX-WORKSHOP] create agent profile failed:', error);
    alert(`Agent 계정 준비에 실패했습니다: ${error?.message || error}`);
    setSettingsStatus(`Agent 계정 준비 실패: ${error?.message || error}`, 'error');
    return null;
  }
}

function applyAgentLoginStatus(result) {
  if (!result?.ok) return;
  state.agentStatus = {
    ...(state.agentStatus || {}),
    profiles: Array.isArray(result.profiles) ? result.profiles : (state.agentStatus?.profiles || []),
  };
  state.agentStatusSignature = agentStatusSignature(state.agentStatus);
  renderEntryStatus();
  renderAgentStatusPanel();
  renderAgentSettingsSection();
}

function stopAgentLoginPolling() {
  if (state.loginPollTimer) {
    clearInterval(state.loginPollTimer);
    state.loginPollTimer = null;
  }
}

function getAgentLoginResultType(result = {}) {
  if (result?.ready) return 'success';
  // A delayed check is not an error: the login is untouched.
  if (result?.delayed) return 'info';
  return 'error';
}

function getAgentLoginResultMessage(provider, result = {}) {
  const label = agentProviderLabel(provider);
  if (result?.ready) {
    return result.message || `${label} 로그인 세션이 실제 실행으로 확인되었습니다.`;
  }
  if (result?.delayed) {
    return `${label} 확인 지연 — 로그인은 그대로 유지됩니다. [다시 확인]을 눌러 주세요.`;
  }
  if (result?.quotaExceeded) {
    return result.message || `${label} 로그인은 되어 있지만 구독 사용량/한도 때문에 지금은 실행할 수 없습니다.`;
  }
  return result?.message || result?.error || `${label} 인증이 만료되었거나 로그인 세션을 확인하지 못했습니다.`;
}

async function checkAgentLoginStatus(provider = state.activeAgentProvider, profileId = '', options = {}) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const api = getBridgeApi();
  const payload = { id: profileId || undefined, provider: normalizedProvider, verify: options.verify === true };
  if (options.showStatus) {
    setSettingsStatus(`${agentProviderLabel(normalizedProvider)} 로그인 세션을 실제 실행으로 확인하는 중입니다...`);
  }
  const result = typeof api?.checkAgentLogin === 'function'
    ? await api.checkAgentLogin(payload)
    : await api?.invoke?.('agent-mode:check-login', payload);

  if (result) state.lastLoginCheck = { ...(state.lastLoginCheck || {}), [normalizedProvider]: { ...result, at: Date.now() } };
  applyAgentLoginStatus(result);
  if (options.showStatus) {
    setSettingsStatus(getAgentLoginResultMessage(normalizedProvider, result), getAgentLoginResultType(result));
    addLog(getAgentLoginResultMessage(normalizedProvider, result), result?.ready ? 'success' : 'warning');
  }
  return result || { ok: false, ready: false };
}

async function verifyActiveAgentLogin(options = {}) {
  loadExecutionPrefs();
  /**
   * ⚡ v3.8.722 — 방금 받아 온 상태를 또 강제로 받지 않는다.
   *
   * 배지에서 에이전트를 고르면 setExecutionMode 가 이미 `loadAgentModeStatus(true)` 를 마친 뒤
   * 이 함수가 불린다. 여기서 또 force 로 받으면 CLI 감지가 한 번 더 돈다(사장님: "너무 느리게 바뀐다").
   * 상태가 있으면 그대로 쓰고, 없을 때만 받아 온다.
   */
  await loadAgentModeStatus(!state.agentStatus);
  const profile = getSelectedAgentProfile();
  // v3.8.612: 자기 자신을 참조하던 줄을 되돌린다 (아래 주석 참고)
  const provider = normalizeAgentProviderId(profile?.provider || state.activeAgentProvider);
  if (!profile) {
    const message = `${agentProviderLabel(provider)} 로그인 계정을 찾지 못했습니다. 환경설정에서 로그인 창 열기로 구독 계정을 먼저 연결해주세요.`;
    if (options.showStatus) {
      setSettingsStatus(message, 'error');
      addLog(message, 'warning');
    }
    return { ok: false, ready: false, error: message, message };
  }
  return checkAgentLoginStatus(profile.provider, profile.id, {
    verify: true,
    showStatus: options.showStatus === true,
  });
}

async function refreshAgentSettingsAndVerify(provider = state.activeAgentProvider, profileId = '') {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const selectedProfileId = profileId || $('agentModeSettingsProfileSelect')?.value || getActiveAgentProfileId(normalizedProvider);
  setSettingsStatus(`${agentProviderLabel(normalizedProvider)} 로그인, 이미지, 발행 연동을 실제로 확인합니다...`);
  await loadAgentModeStatus(true);
  const profile = selectedProfileId
    ? getProfileById(normalizedProvider, selectedProfileId)
    : getProviderProfile(normalizedProvider);
  if (!profile) {
    const message = `${agentProviderLabel(normalizedProvider)} 로그인 계정이 없습니다. 먼저 로그인 계정 추가하기 또는 로그인 창 열기를 눌러주세요.`;
    setSettingsStatus(message, 'error');
    addLog(message, 'warning');
    return verifyAgentExecutionReadiness({ showStatus: true });
  }
  const login = await checkAgentLoginStatus(normalizedProvider, profile.id, { verify: true, showStatus: true });
  return verifyAgentExecutionReadiness({ showStatus: true, agentResult: login });
}

function startAgentLoginPolling(provider = state.activeAgentProvider, profileId = '') {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const label = agentProviderLabel(normalizedProvider);
  stopAgentLoginPolling();
  state.loginPollStartedAt = Date.now();

  const tick = async () => {
    try {
      const result = await checkAgentLoginStatus(normalizedProvider, profileId, { verify: true });
      if (result?.ready) {
        stopAgentLoginPolling();
        setSettingsStatus(result.message || `${label} 로그인 완료를 확인했습니다. 이제 Agent 모드에서 사용할 수 있습니다.`, 'success');
        addLog(`${label} 로그인 완료가 자동 확인되었습니다.`, 'success');
        return;
      }

      if (normalizedProvider === 'muse-code' && (result?.subscriptionRequired || result?.quotaExceeded)) {
        stopAgentLoginPolling();
        setSettingsStatus(result.message, 'warning');
        return;
      }
      if (Date.now() - state.loginPollStartedAt > 5 * 60 * 1000) {
        stopAgentLoginPolling();
        setSettingsStatus(`${label} 로그인 완료를 아직 확인하지 못했습니다. 브라우저 로그인이 끝났다면 상태 새로고침을 한 번 눌러주세요.`, 'error');
      }
    } catch (error) {
      console.warn('[CODEX-WORKSHOP] login polling failed:', error);
    }
  };

  tick();
  state.loginPollTimer = setInterval(tick, 8000);
}

/**
 * Plain yes/no before anything is installed, asked in an in-app modal (a native confirm() can open behind the
 * window and look like a freeze). Resolves true only for an explicit yes. The answer is also told to main,
 * which refuses without it.
 */
async function confirmAgentInstall(label) {
  try {
    return await askAppConfirm({
      title: `${label} 설치`,
      message: `${label} 를 설치할까요?`,
      detail: '공식 설치 파일을 받아 이 PC 에 설치합니다. 이미 있는 프로그램은 바꾸지 않습니다.',
      confirmLabel: '설치',
      cancelLabel: '취소',
    }) === true;
  } catch {
    return false;
  }
}

/**
 * Plain yes/no before Codex is upgraded (a run found it too old), asked in the same in-app modal.
 * Resolves true only for an explicit yes; main refuses the upgrade without it.
 */
async function confirmAgentUpgrade(label) {
  try {
    return await askAppConfirm({
      title: `${label} 업그레이드`,
      message: `${label} 를 새 버전으로 업그레이드할까요?`,
      detail: '지금 쓰는 모델은 더 새로운 버전이 있어야 합니다. 공식 설치 파일을 받아 바꾸며, 로그인은 그대로 유지됩니다.',
      confirmLabel: '업그레이드',
      cancelLabel: '취소',
    }) === true;
  } catch {
    return false;
  }
}

/** Progress of the one-button connection, kept per engine so a redraw of the panel shows the same line. */
function setAgentConnectProgress(provider, line, tone = 'info') {
  state.agentConnectProgress = { ...(state.agentConnectProgress || {}), [provider]: { line, tone } };
  const el = $('agentConnectProgress');
  if (el && normalizeAgentProviderId(state.activeAgentProvider) === provider) {
    el.textContent = line;
    el.className = `agent-connect-progress is-${tone}`;
  }
}

/**
 * Upgrade after the user's yes (confirmAgentUpgrade): the official download only - when it fails it says so and
 * nothing else is installed. Progress goes to the same modal as the install. Never throws.
 */
async function upgradeAgentTool(provider = state.activeAgentProvider) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const label = agentProviderLabel(normalizedProvider);
  const verb = '업그레이드';
  const api = getBridgeApi();
  const progressLines = [];
  const stopProgress = typeof api?.onAgentInstallProgress === 'function'
    ? api.onAgentInstallProgress((p) => {
      if (normalizeAgentProviderId(p?.provider) !== normalizedProvider) return;
      if (p.stage !== 'download') progressLines.push(`▶ ${p.message}`);
      updateAgentInstallModal({
        label,
        verb,
        status: typeof p.percent === 'number' ? `${p.message} (${p.percent}%)` : p.message,
        output: progressLines.join('\n'),
        type: 'info',
      });
    })
    : null;
  try {
    state.installRunning = true;
    openAgentInstallModal(label, verb);
    updateAgentInstallModal({
      label,
      verb,
      status: `${label} 새 버전을 받는 중입니다.`,
      output: '공식 설치 파일을 내려받아 새 버전으로 바꿉니다(약 160MB · 인터넷 속도에 따라 1~5분).\n창을 닫지 말고 기다려주세요. 로그인은 그대로 유지됩니다.',
      type: 'info',
    });
    const upgradeArgs = { provider: normalizedProvider, confirmed: true };
    const result = typeof api?.upgradeAgentTool === 'function'
      ? await api.upgradeAgentTool(upgradeArgs)
      : await api?.invoke?.('agent-mode:upgrade-tool', upgradeArgs);
    if (!result?.ok) {
      const message = result?.error || `${label} 업그레이드에 실패했습니다.`;
      updateAgentInstallModal({
        label,
        verb,
        status: message,
        output: [result?.command ? `명령: ${result.command}` : '', result?.output || ''].filter(Boolean).join('\n\n'),
        type: 'error',
      });
      setSettingsStatus(message, 'error');
      addLog(message, 'warning');
      return { ok: false, error: message };
    }
    updateAgentInstallModal({
      label,
      verb,
      status: `${label} 업그레이드가 완료되었습니다.`,
      output: [result.command ? `명령: ${result.command}` : '', result.output || '', result.tool?.version ? `확인: ${result.tool.version}` : ''].filter(Boolean).join('\n\n'),
      type: 'success',
    });
    setSettingsStatus(`${label} 업그레이드가 완료되었습니다.`, 'success');
    addLog(`${label} 업그레이드가 완료되었습니다.`, 'success');
    await loadAgentModeStatus(true);
    return result;
  } catch (error) {
    const message = `${label} 업그레이드를 실행하지 못했습니다: ${error?.message || error}`;
    console.error('[CODEX-WORKSHOP] upgrade agent tool failed:', error);
    updateAgentInstallModal({ label, verb, status: message, output: error?.message || String(error || ''), type: 'error' });
    setSettingsStatus(message, 'error');
    return { ok: false, error: message };
  } finally {
    try { stopProgress?.(); } catch { /* ignore */ }
    state.installRunning = false;
  }
}

/**
 * The one [연결하기] button: 1/4 check -> 2/4 install (asks first) -> 3/4 login -> 4/4 real answer.
 * Finished steps are skipped; a merely slow check stops without installing or logging in; the user's
 * engine choice is never changed.
 */
async function connectAgent(provider = state.activeAgentProvider, button = null) {
  const normalized = normalizeAgentProviderId(provider);
  const label = agentProviderLabel(normalized);
  if (state.connectRunning?.[normalized]) return null;
  const status = await loadAgentModeStatus(true);
  if (!isMaxAgentAllowed(status)) {
    setSettingsStatus(status?.message || 'Agent 모드는 3개월 이상 코드에서 사용할 수 있습니다.', 'error');
    return null;
  }
  state.connectRunning = { ...(state.connectRunning || {}), [normalized]: true };
  const previousText = button?.textContent || '';
  if (button) { button.disabled = true; button.textContent = '연결 중…'; }

  const api = getBridgeApi();
  const call = (method, channel, payload) => (typeof api?.[method] === 'function' ? api[method](payload) : api?.invoke?.(channel, payload));
  const flowApi = {
    loadStatus: () => loadAgentModeStatus(true),
    getProfile: () => getActiveAgentProfile(normalized),
    ensureProfile: () => createAgentProfile(normalized),
    checkLogin: (profileId) => checkAgentLoginStatus(normalized, profileId, { verify: true }),
    installTool: async () => {
      const installed = await installAgentTool(normalized, null, { thenLogin: false, confirmed: true });
      return installed?.ok ? { ok: true } : { ok: false, delayed: installed?.delayed === true, message: installed?.error };
    },
    upgradeTool: async () => {
      const upgraded = await upgradeAgentTool(normalized);
      return upgraded?.ok ? { ok: true } : { ok: false, message: upgraded?.error };
    },
    startLogin: async (profileId) => {
      const started = await call('startAgentLogin', 'agent-mode:start-login', { id: profileId, provider: normalized });
      if (normalized === 'muse-code' && started?.code) alert('Meta 화면의 코드가 ' + started.code + '와 일치할 때만 승인해 주세요.');
      return { ok: started?.ok === true, message: started?.error };
    },
    verifyAnswer: () => call('verifyAgentAnswer', 'agent-mode:verify-answer', { provider: normalized }),
  };
  try {
    return await runAgentConnect({
      provider: normalized,
      label,
      api: flowApi,
      confirmInstall: () => confirmAgentInstall(label),
      confirmUpgrade: () => confirmAgentUpgrade(label),
      report: (line, tone) => {
        setAgentConnectProgress(normalized, line, tone);
        addLog(line, tone === 'error' ? 'warning' : tone === 'success' ? 'success' : 'info');
      },
    });
  } finally {
    state.connectRunning = { ...(state.connectRunning || {}), [normalized]: false };
    if (button?.isConnected) { button.disabled = false; button.textContent = previousText; }
    renderAgentSettingsSection();
  }
}

async function installAgentTool(provider = state.activeAgentProvider, triggerButton = null, options = {}) {
  const normalizedProvider = normalizeAgentProviderId(provider);
  const label = agentProviderLabel(normalizedProvider);
  const api = getBridgeApi();
  if (options.confirmed !== true && !(await confirmAgentInstall(label))) {
    setSettingsStatus(`${label} 설치를 하지 않았습니다.`);
    return null;
  }
  const previousText = triggerButton?.textContent || '';
  // v3.8.755: 설치 창에 단계·% 를 보여준다 — 시니어 고객이 멈춘 줄 알고 끄지 않게
  const progressLines = [];
  const stopProgress = typeof api?.onAgentInstallProgress === 'function'
    ? api.onAgentInstallProgress((p) => {
      if (normalizeAgentProviderId(p?.provider) !== normalizedProvider) return;
      if (p.stage !== 'download') progressLines.push(`▶ ${p.message}`);
      updateAgentInstallModal({
        label,
        status: typeof p.percent === 'number' ? `${p.message} (${p.percent}%)` : p.message,
        output: progressLines.join('\n'),
        type: 'info',
      });
    })
    : null;

  try {
    state.installRunning = true;
    openAgentInstallModal(label);
    if (triggerButton) {
      triggerButton.disabled = true;
      triggerButton.textContent = `${label} 설치 중...`;
    }
    setSettingsStatus(`${label} 설치를 시작했습니다. 설치 모달에서 진행 상태를 확인하세요.`);
    updateAgentInstallModal({
      label,
      status: `${label} 설치 명령을 실행 중입니다.`,
      output: normalizedProvider === 'codex'
        ? 'OpenAI 공식 Codex 를 내려받아 설치합니다(약 160MB · 인터넷 속도에 따라 1~5분).\n창을 닫지 말고 기다려주세요. 끝나면 로그인 창이 자동으로 열립니다.'
        : normalizedProvider === 'gemini'
          ? 'Google 공식 사이트에서 Antigravity CLI를 설치합니다.\n창을 닫지 말고 기다려주세요. 끝나면 로그인 창이 자동으로 열립니다.'
          : '공식 설치 명령 실행 중...',
      type: 'info',
    });
    const installArgs = { provider: normalizedProvider, confirmed: true };
    const result = typeof api?.installAgentTool === 'function'
      ? await api.installAgentTool(installArgs)
      : await api?.invoke?.('agent-mode:install-tool', installArgs);

    if (!result?.ok) {
      const output = [
        result?.command ? `명령: ${result.command}` : '',
        result?.error ? `오류: ${result.error}` : '',
        result?.output || '',
      ].filter(Boolean).join('\n\n');
      updateAgentInstallModal({
        label,
        status: result?.error || `${label} 설치에 실패했습니다.`,
        output,
        type: 'error',
      });
      alert(result?.error || `${label} 설치에 실패했습니다.`);
      setSettingsStatus(result?.error || `${label} 설치에 실패했습니다.`, 'error');
      // main never overwrites an existing program: tell the connect chain it is "delayed", not "failed"
      return result?.alreadyInstalled ? { ok: false, delayed: true, error: result.error } : null;
    }

    const verified = result.verified || result.tool?.usable === true;
    // v3.8.241: PATH 미등록 케이스 자동 감지 — 설치는 끝났는데 검증만 실패한 경우 안내 보강
    const rawOutput = String(result.output || '');
    const pathHint = /not in your PATH|Add it by opening|System Properties|Environment Variables/i.test(rawOutput);
    const successHint = /successfully installed|Setting up launcher/i.test(rawOutput);
    const installedButPathMissing = !verified && successHint && pathHint;
    const guidance = installedButPathMissing
      ? '\n\n────────────────\n💡 자동 해결됨: 공식 설치기는 PATH 등록만 안 했을 뿐 설치 자체는 성공했습니다.\nLEADERNAM은 .local\\bin 경로를 직접 찾아서 사용하므로 별도 PATH 설정 없이 바로 사용 가능합니다.\n[로그인 창 열기]를 눌러 진행하세요.\n────────────────'
      : '';
    const output = [
      result.command ? `명령: ${result.command}` : '',
      result.output || '',
      result.tool?.version ? `\n확인: ${result.tool.version}` : '',
      !verified && result.tool?.error ? `\n실행 확인 오류: ${result.tool.error}` : '',
      guidance,
    ].filter(Boolean).join('\n\n');
    const finalVerified = verified || installedButPathMissing;
    updateAgentInstallModal({
      label,
      status: finalVerified
        ? `${label} 설치가 완료되었습니다.${installedButPathMissing ? ' (PATH 자동 우회 적용)' : ''}`
        : `${label} 설치는 끝났지만 실행 확인이 필요합니다.`,
      output,
      type: finalVerified ? 'success' : 'error',
    });
    setSettingsStatus(finalVerified
      ? `${label} 설치가 완료되었습니다. 이제 로그인 창 열기를 눌러주세요.`
      : `${label} 설치는 끝났지만 실행 확인이 필요합니다. 설치 로그를 확인해주세요.`,
      finalVerified ? 'success' : 'error');
    addLog(`${label} 설치 명령이 완료되었습니다.`, finalVerified ? 'success' : 'warning');
    await loadAgentModeStatus(true);
    // v3.8.755: 원클릭 — 설치가 확인되면 로그인 창까지 이어서 연다
    if (finalVerified && options.thenLogin !== false) {
      // 할 일은 맨 위 상태 줄에 — 로그 상자 아래쪽은 스크롤해야 보여 시니어 고객이 놓친다(실제 화면 확인)
      const account = normalizedProvider === 'codex' ? 'ChatGPT' : normalizedProvider === 'muse-code' ? 'Meta' : normalizedProvider === 'gemini' ? 'Google' : 'Claude';
      updateAgentInstallModal({
        label,
        status: `${label} 설치 완료! 곧 열리는 브라우저에서 ${account} 계정으로 로그인만 해주세요.`,
        output: `${output}\n\n────────────────\n브라우저가 열리면 ${account} 계정으로 로그인만 해주세요. 나머지는 자동으로 확인됩니다.`,
        type: 'success',
      });
      await startAgentLogin(normalizedProvider, '', { skipInstall: true });
    }
    return result;
  } catch (error) {
    console.error('[CODEX-WORKSHOP] install agent tool failed:', error);
    updateAgentInstallModal({
      label,
      status: `${label} 설치 실행 중 오류가 발생했습니다.`,
      output: error?.message || String(error || ''),
      type: 'error',
    });
    alert(`${label} 설치를 실행하지 못했습니다: ${error?.message || error}`);
    setSettingsStatus(`${label} 설치 실행 실패: ${error?.message || error}`, 'error');
    return null;
  } finally {
    try { stopProgress?.(); } catch { /* ignore */ }
    state.installRunning = false;
    if (triggerButton) {
      triggerButton.disabled = false;
      triggerButton.textContent = previousText || `${label} 설치하기`;
    }
  }
}

async function startAgentLogin(provider = state.activeAgentProvider, profileId = '', options = {}) {
  const status = await loadAgentModeStatus(true);
  if (!isMaxAgentAllowed(status)) {
    alert(status?.message || 'Agent 모드는 3개월 이상 코드에서 사용할 수 있습니다.');
    return;
  }

  const normalizedProvider = normalizeAgentProviderId(provider);
  const tool = status?.tools?.[normalizedProvider];
  const label = agentProviderLabel(normalizedProvider);
  // A program that is on this PC but whose check did not finish is "delayed": re-check it, never install over it.
  if (tool?.installed && tool.usable === false) {
    setSettingsStatus(`${label} 확인 지연 — 로그인은 그대로 유지됩니다. [다시 확인]을 눌러 주세요.`);
    addLog(`${label} 확인이 지연됐습니다. 설치하지 않고 다시 확인을 기다립니다.`, 'warning');
    return;
  }
  // Nothing is installed without a yes. After the yes the flow goes on to the login window (once).
  if (!tool?.installed && !options.skipInstall) {
    if (!(await confirmAgentInstall(label))) {
      setSettingsStatus(`${label} 설치를 하지 않았습니다. 필요하면 [연결하기]를 다시 눌러 주세요.`);
      return;
    }
    const installed = await installAgentTool(normalizedProvider, null, { thenLogin: false, confirmed: true });
    if (installed?.ok) await startAgentLogin(normalizedProvider, profileId, { skipInstall: true });
    return;
  }
  if (!tool?.installed) {
    setSettingsStatus(`${label} 설치가 먼저 필요합니다. 설치 버튼으로 설치/확인을 끝낸 뒤 로그인 창을 열어주세요.`, 'error');
    return;
  }

  let profile = profileId ? getProfileById(normalizedProvider, profileId) : null;
  if (!profile) {
    profile = getSelectedProfileByUi(normalizedProvider);
  }
  if (!profile) {
    profile = getProviderProfile(normalizedProvider);
  }
  let createdForLogin = false;
  if (!profile) {
    profile = await createAgentProfile(normalizedProvider);
    createdForLogin = !!profile;
  }
  // Only an account the caller named (or one just created for this login) counts as a choice.
  if (profile && (profileId || createdForLogin)) {
    setActiveAgentProfile(normalizedProvider, profile.id);
  }
  if (!profile) {
    alert('로그인할 Agent 계정 준비에 실패했습니다.');
    return;
  }

  if (isAgentProfileReady(profile)) {
    const check = await checkAgentLoginStatus(normalizedProvider, profile.id, { verify: true, showStatus: true });
    if (check?.ready) {
      setSettingsStatus(check.message || `${label} 로그인 완료 상태입니다. 바로 Agent 모드에서 사용할 수 있습니다.`, 'success');
      addLog(`${label} 로그인 완료 상태를 확인했습니다.`, 'success');
      return;
    }
    if (check?.quotaExceeded) {
      return;
    }
    setSettingsStatus(`${label} 저장된 세션은 있지만 실제 실행 인증이 실패했습니다. 로그인 창을 다시 엽니다.`, 'error');
  }

  const api = getBridgeApi();
  try {
    const result = typeof api?.startAgentLogin === 'function'
      ? await api.startAgentLogin({ id: profile.id, provider: normalizedProvider })
      : await api?.invoke?.('agent-mode:start-login', { id: profile.id, provider: normalizedProvider });

    if (!result?.ok) {
      alert(result?.error || '로그인 창을 열지 못했습니다.');
      setSettingsStatus(result?.error || '로그인 창을 열지 못했습니다.', 'error');
      return;
    }

    if (normalizedProvider === 'muse-code' && result.code) alert('Meta 화면의 코드가 ' + result.code + '와 일치할 때만 승인해 주세요.');
    const commandEl = $(AGENT_LOGIN_COMMAND_ID);
    if (commandEl) commandEl.value = result.command || profile.loginCommand || '';
    const settingsCommandEl = $('agentModeSettingsLoginCommand');
    if (settingsCommandEl) settingsCommandEl.value = result.command || profile.loginCommand || '';
    setSettingsStatus(`${label} 로그인 브라우저를 열었습니다. 로그인 완료 여부를 자동으로 확인하는 중입니다.`);
    addLog(`${label} 로그인 브라우저를 열었습니다. 완료되면 앱 상태가 자동으로 바뀝니다.`, 'info');
    startAgentLoginPolling(normalizedProvider, profile.id);
  } catch (error) {
    console.error('[CODEX-WORKSHOP] start agent login failed:', error);
    alert(`로그인 창을 열 수 없습니다: ${error?.message || error}`);
    setSettingsStatus(`로그인 창 실행 실패: ${error?.message || error}`, 'error');
  }
}

/** 작업실에 남아 있는 payload 가 지금 화면(키워드·작성자 요청)과 같은가 — 다르면 새로 만든다 */
function isSavedPayloadCurrent(saved) {
  if (!saved) return false;
  let urlMode = false;
  try { urlMode = localStorage.getItem('singleInputMode') === 'url'; } catch { /* 기본 키워드 모드 */ }
  if (urlMode !== (saved.urlBasedGeneration === true)) return false;
  if (urlMode) {
    const references = (document.getElementById('referenceUrl')?.value || '').split('\n');
    const currentUrls = getReferenceLines({
      urlBasedGeneration: true,
      sourceUrl: references[0],
      manualCrawlUrls: [1, 2, 3].map(i => document.getElementById(`manualCrawlUrl${i}`)?.value).concat(references),
      affiliateLinks: (document.getElementById('affiliateLinks')?.value || '').split(/[\n,]+/),
    });
    if (JSON.stringify(currentUrls) !== JSON.stringify(getReferenceLines(saved))) return false;
    return sameUserRequest(saved.userRequest, document.getElementById('userRequestNote')?.value);
  }
  const keyword = (document.getElementById('keywordInput')?.value || '').trim();
  const savedKeyword = String(saved.topic || saved.keyword || '').trim();
  if (keyword && savedKeyword && keyword !== savedKeyword) return false;
  return sameUserRequest(saved.userRequest, document.getElementById('userRequestNote')?.value);
}

async function runAgentJob({ payload: inputPayload = null, button = null, source = 'modal' } = {}) {
  loadExecutionPrefs();
  if (state.executionMode !== 'agent') {
    throw new Error('현재 API 키 모드입니다. 환경설정에서 Agent 모드를 선택한 뒤 다시 실행해주세요.');
  }

  const status = await loadAgentModeStatus(true);
  if (!isMaxAgentAllowed(status)) {
    throw new Error(status?.message || 'Max Agent Mode는 3개월 이상 코드에서 사용할 수 있습니다.');
  }

  if (source === 'posting') {
    updateAgentProgress(24, 'Agent 모드: 라이선스와 구독 권한을 확인했습니다.');
  }

  let profile = getSelectedAgentProfile();
  if (!profile) {
    profile = await createAgentProfile(state.activeAgentProvider);
  }
  if (!profile) {
    throw new Error('Agent 계정 준비에 실패했습니다. 먼저 로그인 창 열기로 구독 계정 로그인을 진행해주세요.');
  }
  if (['gemini', 'muse-code'].includes(profile.provider) && !isAgentProfileReady(profile)) {
    const status = await checkAgentLoginStatus(profile.provider, profile.id, {verify:true});
    if (!status?.ready) throw new Error(status?.message || '에이전트 계정 연결을 확인해 주세요.');
    profile = status.profile;
  }
  if (!isAgentProfileReady(profile)) {
    const providerLabel = agentProviderLabel(state.activeAgentProvider);
    setSettingsStatus(`${providerLabel} 로그인 완료가 필요합니다. 로그인 성공이 자동으로 감지됩니다.`, 'error');
    throw new Error(`${providerLabel} 로그인이 아직 완료되지 않았습니다. 로그인 창 열기를 누른 뒤 완료될 때까지 기다려주세요.`);
  }

  const providerLabelForCheck = agentProviderLabel(profile.provider);
  if (source === 'posting') {
    updateAgentProgress(28, `${providerLabelForCheck} 로그인 세션을 실제 실행으로 확인합니다.`);
  }
  const loginCheck = await checkAgentLoginStatus(profile.provider, profile.id, { verify: true, showStatus: true });
  if (!loginCheck?.ready) {
    throw new Error(getAgentLoginResultMessage(profile.provider, loginCheck));
  }

  if (source === 'posting') {
    updateAgentProgress(30, `${agentProviderLabel(profile.provider)} 로그인 상태를 확인했습니다.`);
  }

  // v3.8.777 — 작업실을 연 뒤 키워드·작성자 요청을 바꿨으면 열 때 만든 payload 를 쓰지 않는다(같은 키워드 + 다른 요청 = 다른 작업)
  const payload = inputPayload || (isSavedPayloadCurrent(state.payload) ? state.payload : null) || await createPreviewPayload();
  const topic = getTopic(payload);
  if (!hasGenerationInput(payload)) {
    throw new Error(payload.urlBasedGeneration === true ? '글을 생성할 올바른 URL을 입력해주세요.' : '먼저 키워드나 제목을 입력해주세요.');
  }

  const reuseEditedTasks = source === 'modal' && payload === state.payload;
  state.payload = payload;
  const editedArticleTask = reuseEditedTasks ? $('codexArticleTask')?.value?.trim() : '';
  const editedImageTask = reuseEditedTasks ? $('codexImageTask')?.value?.trim() : '';
  state.articleTask = editedArticleTask || buildCodexArticleTask(payload);
  state.imageTask = editedImageTask || buildCodexImageTask(payload);
  setModalValues();
  if (source === 'posting') {
    updateAgentProgress(38, '글 작성 지시서와 이미지 설정을 준비했습니다.');
  }

  const providerLabel = agentProviderLabel(profile.provider);
  if (button) {
    button.disabled = true;
    button.textContent = 'Agent 생성 중...';
  }
  setAgentRunStatus(`${providerLabel}가 현재 상세설정을 읽고 글 생성을 시작했습니다. 첫 실행은 로그인 상태 확인 때문에 시간이 걸릴 수 있습니다.`);
  addLog(`${providerLabel} Agent 생성을 시작했습니다.`, 'info');

  const api = getBridgeApi();
  if (source === 'posting') {
    updateAgentProgress(46, `${providerLabel}가 글 본문을 생성 중입니다. 이미지는 글 완성 후 생성합니다.`);
  }

  const request = {
    profileId: profile.id,
    provider: profile.provider,
    payload: profile.provider === 'muse-code' ? { ...payload, agentModel: getAgentModel(profile.provider) } : payload,
    articleTask: state.articleTask,
    imageTask: state.imageTask,
    title: topic,
  };

  let agentRunSettled = false;
  let imageStageTimer = null;
  if (source === 'posting') {
    imageStageTimer = setTimeout(() => {
      if (!agentRunSettled) {
        updateAgentProgress(62, `${providerLabel}가 글 구조를 정리 중입니다. 이미지 생성은 다음 단계에서 진행합니다.`);
      }
    }, 15000);
  }

  let result;
  try {
    result = typeof api?.runAgentJob === 'function'
      ? await api.runAgentJob(request)
      : await api?.invoke?.('agent-mode:run-job', request);
  } finally {
    agentRunSettled = true;
    if (imageStageTimer) clearTimeout(imageStageTimer);
  }

  if (!result?.ok) {
    // v3.8.415: 사용자가 중지시킨 것을 '실패'로 보고하면 안 된다.
    //   Agent 모드는 codex/claude CLI 를 자식 프로세스로 띄우는데, cancel-token 만으로는
    //   그 프로세스를 못 멈춘다 — main 프로세스가 실제로 트리 킬한 뒤 이 result.canceled 로 알려준다.
    //   여기서 놓치면 posting.js 의 catch 가 "❌ 발행 오류" 빨간 알림을 띄운다(사용자가 직접 멈췄는데도).
    if (result?.canceled) {
      setAgentRunStatus('작업을 중지했습니다.', 'warning');
      const canceledErr = new Error('작업을 중지했습니다.');
      canceledErr.canceled = true;
      throw canceledErr;
    }
    // v3.8.382: 인증 만료는 재시도해도 무조건 실패한다 — 연속발행이 남은 항목을 헛돌지 않도록 신호를 남긴다.
    if (result?.authRequired) {
      try { window.__agentAuthRevoked = true; } catch { /* noop */ }
    }
    // Stopped because Codex is too old: nothing was upgraded or switched. Refresh so the connection screen shows
    // "업그레이드 필요" (its button asks before upgrading).
    if (result?.upgradeRequired) {
      loadAgentModeStatus(true).catch(() => { /* the status line catches up on the next refresh */ });
    }
    const detail = [result?.error, result?.stderr, result?.stdout].filter(Boolean).join('\n\n').trim();
    setAgentRunStatus(detail || 'Agent 생성에 실패했습니다.', 'error');
    throw new Error(detail || result?.error || 'Agent 생성에 실패했습니다. 로그인 상태를 확인해주세요.');
  }

  let content = String(result.content || '').trim();
  if (!content) {
    setAgentRunStatus('Agent는 완료되었지만 HTML 출력물이 비어 있습니다.', 'error');
    throw new Error('Agent 출력물이 비어 있습니다. 상세설정을 확인한 뒤 다시 시도해주세요.');
  }

  // v3.8.87: Agent 본문 길이·구조 검증
  // v3.8.100: 짧으면 codex 자동 재시도 (사용자 반복 보고 — 농어촌 글 1 min read).
  //   기존: 경고만 띄우고 그대로 진행 → 짧은 글 발행됨.
  //   해결: < 3,000자 또는 H2 < 3개면 강화된 instructions로 1회 재호출.
  let plainLen = content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
  let h2Count = (content.match(/<h2[^>]*>/gi) || []).length;
  // v3.8.778 — 실제로 쓰인 글의 작업 ID(재시도 글을 쓰면 재시도 작업 ID). 강제 발행 감사 기록의 글 ID 가 된다
  let adoptedJobId = result.jobId || '';
  if (source === 'posting') {
    updateAgentProgress(72, `Agent 산출물 회수 (${plainLen.toLocaleString()}자, H2 ${h2Count}개)`, plainLen < 3000 ? 'warning' : 'success');
  }

  if (profile.provider === 'muse-code' && (plainLen < 3000 || h2Count < 3)) throw new Error('Muse Code 본문이 짧거나 소제목이 부족합니다. 자동 재생성과 발행을 중지했습니다.');
  if (plainLen < 3000 || h2Count < 3) {
    addLog(`⚠️ Agent 본문이 짧습니다 (${plainLen}자 / H2 ${h2Count}개) — 자동 재호출 시도`, 'warning');
    setAgentRunStatus(`🔄 본문 부족 (${plainLen}자) — 더 풍부하게 재시도`, 'warning');
    try {
      const retryHeadings = Array.isArray(payload.folderImageH2Titles)
        ? payload.folderImageH2Titles.map(title => String(title || '').trim()).filter(Boolean)
        : [];
      const retryH2Rule = retryHeadings.length > 0
        ? `H2는 아래 ${retryHeadings.length}개를 제목과 순서까지 그대로 사용: ${retryHeadings.join(' / ')}`
        : 'H2 정확히 6~8개';
      const retryPayload = {
        ...payload,
        articleTask: (payload.articleTask || '') +
          `\n\n🚨🚨🚨 **재시도 — 본문 분량 강제**: 직전 응답이 본문 ${plainLen}자, H2 ${h2Count}개로 부족했습니다.\n` +
          `반드시 다음 규칙을 지켜 result/article.html을 완전히 새로 작성하세요:\n` +
          `- ${retryH2Rule}\n` +
          `- 각 H2 본문 최소 1,200자 (전체 평문 8,000자 이상)\n` +
          `- 도입부 600자+, 결론 400자+, 잘림 절대 금지\n` +
          `- 마지막은 반드시 </div> 또는 </article> 닫기 태그`,
      };
      const retryResult = await window.api.runAgentJob({
        provider: profile.provider,
        profileId: profile.id,
        payload: retryPayload,
        articleTask: retryPayload.articleTask,
        imageTask: payload.imageTask || '',
      });
      if (retryResult?.ok && retryResult.content) {
        const newLen = String(retryResult.content).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
        const newH2 = (retryResult.content.match(/<h2[^>]*>/gi) || []).length;
        if (newLen > plainLen) {
          content = retryResult.content;
          adoptedJobId = retryResult.jobId || adoptedJobId;
          plainLen = newLen;
          h2Count = newH2;
          addLog(`✅ Agent 재시도 성공: ${plainLen.toLocaleString()}자 / H2 ${h2Count}개`, 'success');
          setAgentRunStatus(`✅ 재시도 성공 (${plainLen}자)`, 'success');
        } else {
          addLog(`⚠️ Agent 재시도해도 짧음 (${newLen}자) — 원본 유지`, 'warning');
        }
      } else {
        addLog(`⚠️ Agent 재시도 실패 — 원본 유지: ${retryResult?.error || ''}`, 'warning');
      }
    } catch (retryErr) {
      addLog(`⚠️ Agent 재시도 오류: ${retryErr?.message || retryErr}`, 'warning');
    }
  }

  const imageEnhancement = await enhanceCodexAgentImages(content, { ...payload, agentProvider: profile.provider }, result.title || topic);
  content = imageEnhancement.content || content;

  const pasteEl = $('codexResultPaste');
  if (pasteEl) pasteEl.value = content;
  recordAgentUsage(profile.provider, result.jobId || '', result.usage || null);
  setAgentRunStatus(`생성 완료: ${result.title || topic}${result.jobId ? ` · 작업 ID ${result.jobId}` : ''}`);
  setSettingsStatus(`${providerLabel} 작업 1회를 로컬 실행 기록에 저장했습니다.`);
  addLog(`Agent 출력물을 회수했습니다. (${getTextLength(content).toLocaleString()}자)`, 'success');
  state.payload = { ...state.payload, agentJobId: adoptedJobId };
  await applyCodexResult({ thumbnailUrl: imageEnhancement.thumbnailUrl || '' });
  if (source === 'posting') {
    updateAgentProgress(82, '생성 결과를 미리보기에 적용했습니다. 발행 단계로 넘어갑니다.', 'success');
  }

  return {
    ok: true,
    title: result.title || topic,
    content,
    // v3.8.769: 다중계정이 계정별로 발행할 수 있게 썸네일도 함께 돌려준다
    thumbnailUrl: imageEnhancement.thumbnailUrl || '',
    jobId: result.jobId || '',
    provider: profile.provider,
  };
}

async function runAgentJobFromModal() {
  const button = $(RUN_AGENT_JOB_BTN_ID);
  try {
    await runAgentJob({ button, source: 'modal' });
  } catch (error) {
    console.error('[CODEX-WORKSHOP] run agent job failed:', error);
    setAgentRunStatus(`Agent 생성 실패: ${error?.message || error}`, 'error');
    alert(`Agent 생성에 실패했습니다: ${error?.message || error}`);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = `${agentProviderLabel(state.activeAgentProvider)}로 생성`;
    }
  }
}

function setModalValues() {
  const articleEl = $('codexArticleTask');
  const imageEl = $('codexImageTask');
  if (articleEl) articleEl.value = state.articleTask;
  if (imageEl) imageEl.value = state.imageTask;
}

async function copyText(text, label = '내용') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const temp = document.createElement('textarea');
      temp.value = text;
      temp.style.position = 'fixed';
      temp.style.opacity = '0';
      document.body.appendChild(temp);
      temp.select();
      document.execCommand('copy');
      temp.remove();
    }
    addLog(`${label}를 클립보드에 복사했습니다.`, 'success');
  } catch (error) {
    console.error('[CODEX-WORKSHOP] copy failed:', error);
    alert(`${label} 복사에 실패했습니다. 텍스트를 직접 선택해서 복사해주세요.`);
  }
}

function stripCodeFence(raw = '') {
  const text = String(raw || '').trim();
  const fenceMatch = text.match(/^```(?:html|markdown|md)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) return fenceMatch[1].trim();
  return text.replace(/```(?:html|markdown|md)?/gi, '').replace(/```/g, '').trim();
}

function extractTitle(raw = '', payload = {}) {
  const text = stripCodeFence(raw);
  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    || text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (titleMatch) return stripHtml(titleMatch[1]).trim();

  const markdownTitle = text.split('\n').map(line => line.trim()).find(line => /^#\s+/.test(line));
  if (markdownTitle) return markdownTitle.replace(/^#\s+/, '').trim();

  return getTopic(payload) || 'Codex 생성 글';
}

function inlineMarkdown(value = '') {
  return escapeHtml(value)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function markdownToHtml(raw = '', title = '') {
  const lines = stripCodeFence(raw).replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let paragraph = [];
  let listType = '';

  const closeList = () => {
    if (listType) {
      html.push(`</${listType}>`);
      listType = '';
    }
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    closeList();
    html.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`);
    paragraph = [];
  };
  const openList = (type) => {
    if (listType === type) return;
    closeList();
    html.push(`<${type}>`);
    listType = type;
  };

  lines.forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      closeList();
      return;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = Math.min(heading[1].length, 4);
      html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      return;
    }

    const unordered = trimmed.match(/^[-*]\s+(.+)$/);
    if (unordered) {
      flushParagraph();
      openList('ul');
      html.push(`<li>${inlineMarkdown(unordered[1])}</li>`);
      return;
    }

    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (ordered) {
      flushParagraph();
      openList('ol');
      html.push(`<li>${inlineMarkdown(ordered[1])}</li>`);
      return;
    }

    paragraph.push(trimmed);
  });

  flushParagraph();
  closeList();

  const hasH1 = html.some(part => /^<h1/i.test(part));
  const titleHtml = hasH1 ? '' : `<h1>${escapeHtml(title || 'Codex 생성 글')}</h1>`;
  return `<article class="bgpt-wp-ready bgpt-codex-workshop">${titleHtml}${html.join('\n')}</article>`;
}

function normalizeCodexContent(raw = '', payload = {}) {
  const cleaned = stripCodeFence(raw);
  const title = extractTitle(cleaned, payload);
  const looksLikeHtml = /<\/?(article|h1|h2|h3|p|ul|ol|li|blockquote|table|div|section)\b/i.test(cleaned);
  const html = looksLikeHtml ? cleaned : markdownToHtml(cleaned, title);

  return sanitizeHTML(html, {
    allowTags: ['article', 'section', 'div', 'span', 'p', 'br', 'strong', 'b', 'em', 'u', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'a', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'figure', 'figcaption', 'hr'],
    allowAttributes: ['href', 'src', 'alt', 'title', 'class', 'style', 'id', 'target', 'rel', 'width', 'height', 'colspan', 'rowspan'],
  });
}

async function prepareContentForPlatform(html, payload) {
  const targetPlatform = String(payload?.targetPlatform || payload?.platform || '').toLowerCase();
  // v3.8.299: 티스토리도 prepare-publish-content 통과 — H1 중복 제거 + base64 외부 호스팅
  const platform = /wordpress|wp|워드프레스/i.test(targetPlatform)
    ? 'wordpress'
    : (/blogger|blogspot|블로그스팟/i.test(targetPlatform) ? 'blogspot'
    : (/tistory|티스토리/i.test(targetPlatform) ? 'tistory' : ''));

  if (!platform || !window.electronAPI?.invoke) return html;

  try {
    const prepared = await window.electronAPI.invoke('prepare-publish-content', {
      payload: { ...payload, platform },
      platform,
      content: html,
    });
    if (prepared?.ok && typeof prepared.content === 'string' && prepared.content.trim()) {
      addLog(`Codex 산출물을 ${normalizePlatformName(platform)} 발행 형식으로 정리했습니다.`, 'info');
      return prepared.content;
    }
  } catch (error) {
    console.warn('[CODEX-WORKSHOP] prepare-publish-content failed:', error);
  }

  return html;
}

function shouldGenerateH2Image(policy, index) {
  const normalized = normalizeAgentImagePolicy(policy);
  const idx = Number(index) || 0;
  if (normalized === 'thumbnail-only' || normalized === 'none') return false;
  if (normalized === 'odd-only') return idx % 2 === 1;
  if (normalized === 'even-only') return idx % 2 === 0;
  return true;
}

function getImageResultUrl(result) {
  if (!result || result.ok === false) return '';
  return String(
    result.dataUrl
    || result.url
    || result.imageUrl
    || result.thumbnailUrl
    || result.result?.dataUrl
    || result.result?.url
    || ''
  ).trim();
}

function buildAgentThumbnailPrompt(title, topic, includeText) {
  const base = [
    `Korean blog thumbnail, 16:9 landscape, topic: ${title || topic}`,
    'clean editorial composition, realistic but polished, bright contrast, safe non-branded scene',
    'leave enough negative space for title area, no public agency seal, no celebrity face, no watermark',
  ];
  if (includeText) {
    base.push(`include one short bold Korean title text only: "${title || topic}"`);
  } else {
    base.push('no text, no letters, no typography, no captions, no signage');
  }
  return base.join('. ');
}

function buildAgentH2ImagePrompt(h2Text, topic, includeText = false) {
  return [
    `Korean blog body image for section "${h2Text}" in article topic "${topic}"`,
    'realistic lifestyle/editorial scene, clean composition, helpful information mood',
    includeText
      ? `include one short bold Korean heading text only: "${h2Text}"`
      : 'no text, no letters, no captions, no logo, no watermark, no signage',
    '16:9 landscape, natural light, visually distinct from other section images',
  ].join('. ');
}

async function generateAgentImage(engine, prompt, includeText, label, sectionImageTitle = '') {
  const api = getBridgeApi();
  if (!api?.invoke || !engine || engine === 'none') return '';
  try {
    const result = await api.invoke('batch-image-generate', {
      engine,
      quality: 'medium',
      aspectRatio: '16:9',
      prompt,
      includeText: !!includeText,
      // v3.8.770: heading-image text (only sent when it is on); the main process hands it to the dispatcher
      ...(sectionImageTitle ? { sectionImageText: true, sectionImageTitle } : {}),
      publishContext: true,
    });
    const url = getImageResultUrl(result);
    if (!url) {
      if (engine === 'muse-code-image') throw new Error(result?.error || 'Muse Code에서 이미지를 받지 못했습니다.');
      addLog(`${label} 이미지 생성 실패: ${result?.error || '이미지 URL 없음'}`, 'warning');
      return '';
    }
    return url;
  } catch (error) {
    if (engine === 'muse-code-image') throw error;
    addLog(`${label} 이미지 생성 실패: ${error?.message || error}`, 'warning');
    return '';
  }
}

async function enhanceCodexAgentImages(html, payload = {}, title = '') {
  const policy = getPayloadImagePolicy(payload);
  if (policy === 'none') return { content: html, thumbnailUrl: '' };

  const provider = payload.agentProvider || state.activeAgentProvider;
  if (provider === 'muse-code') {
    payload = { ...payload, thumbnailMode:'muse-code-image', h2ImageSource:'muse-code-image' };
    if (payload.customThumbnail && !payload.preGeneratedThumbnail) payload.preGeneratedThumbnail = typeof payload.customThumbnail === 'string' ? {dataUrl:payload.customThumbnail} : payload.customThumbnail;
  }
  addLog(provider === 'muse-code' ? 'Muse Code 구독으로 이미지를 생성합니다.' : '이미지는 Orbit 이미지 엔진/API로 생성합니다.', 'info');
  return await enhanceCodexAgentImages_LEGACY_DISPATCHER(html, payload, title);
}

function removeAgentSuppliedImages(html = '') {
  try {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const root = doc.querySelector('article') || doc.body;
    root.querySelectorAll('figure, img, picture, source').forEach((node) => node.remove());
    root.querySelectorAll('[data-agent-image]').forEach((node) => node.remove());
    return root.tagName.toLowerCase() === 'article' ? root.outerHTML : doc.body.innerHTML;
  } catch {
    return String(html || '')
      .replace(/<figure\b[\s\S]*?<\/figure>/gi, '')
      .replace(/<picture\b[\s\S]*?<\/picture>/gi, '')
      .replace(/<img\b[^>]*>/gi, '');
  }
}

function normalizeFolderH2Title(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*\d+[.)\-:\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getPreGeneratedH2Image(payload = {}, h2Index, h2Title = '') {
  const list = Array.isArray(payload?.preGeneratedImages) ? payload.preGeneratedImages : [];
  const headingKey = normalizeFolderH2Title(h2Title);
  const byTitle = headingKey ? list.find((item) => {
    const src = String(item?.dataUrl || item?.url || '').trim();
    return normalizeFolderH2Title(item?.h2Title) === headingKey && src.length > 0;
  }) : null;
  return byTitle || list.find((item) => {
    const src = String(item?.dataUrl || item?.url || '').trim();
    return Number(item?.h2Index) === Number(h2Index) && src.length > 0;
  }) || null;
}

function shouldLeaveUnmappedFolderImageBlank(payload = {}) {
  const hasManualImages = (Array.isArray(payload?.preGeneratedImages) && payload.preGeneratedImages.length > 0)
    || (Array.isArray(payload?.folderImageH2Titles) && payload.folderImageH2Titles.length > 0)
    || !!String(payload?.preGeneratedThumbnail?.dataUrl || payload?.preGeneratedThumbnail?.url || '').trim();
  const policy = String(payload?.folderImageMissingPolicy || '').toLowerCase();
  return hasManualImages && (policy === 'blank' || policy === 'empty');
}

// dispatcher 기반 (Agent 모드 공통 — 앱 이미지 엔진/API 호출)
async function enhanceCodexAgentImages_LEGACY_DISPATCHER(html, payload = {}, title = '') {
  const policy = getPayloadImagePolicy(payload);
  if (policy === 'none') {
    return { content: html, thumbnailUrl: '' };
  }

  const topic = getTopic(payload) || title;
  const thumbnailEngine = payload.thumbnailMode || payload.thumbnailType || payload.thumbnailSource || 'nanobanana2';
  const h2Engine = payload.h2ImageSource || payload.h2Images?.source || thumbnailEngine;
  const thumbnailTextIncluded = payload.thumbnailTextIncluded !== false && payload.thumbnailIncludeText !== false;
  const h2TextIncluded = payload.h2TextIncluded === true;
  let thumbnailUrl = '';
  let content = removeAgentSuppliedImages(html);

  updateAgentProgress(76, `이미지 정책 적용 중: ${getAgentImagePolicyLabel(policy)}`, 'info');

  if (policy !== 'none') {
    thumbnailUrl = String(payload?.preGeneratedThumbnail?.dataUrl || payload?.preGeneratedThumbnail?.url || '').trim();
    if (thumbnailUrl) {
      addLog('Agent 글용 썸네일은 사용자가 배치한 내 폴더 이미지를 사용합니다.', 'info');
    } else {
      thumbnailUrl = await generateAgentImage(
        thumbnailEngine,
        buildAgentThumbnailPrompt(title || topic, topic, thumbnailTextIncluded),
        thumbnailTextIncluded,
        '썸네일',
        thumbnailEngine === 'muse-code-image' && thumbnailTextIncluded ? (payload.customThumbnailText || title || topic) : ''
      );
    }
    if (thumbnailUrl) {
      addLog(payload?.preGeneratedThumbnail ? '내 폴더 썸네일을 적용했습니다.' : 'Agent 글용 썸네일 이미지를 생성했습니다.', 'success');
      appendAgentGeneratedImagePreview({ url: thumbnailUrl, label: payload?.preGeneratedThumbnail ? '썸네일 (내 폴더)' : '썸네일' });
    }
  }

  if (policy === 'thumbnail-only') {
    return { content, thumbnailUrl };
  }

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(content, 'text/html');
    const root = doc.querySelector('article') || doc.body;
    const h2Nodes = Array.from(root.querySelectorAll('h2'));
    let inserted = 0;

    for (let i = 0; i < h2Nodes.length; i++) {
      const index = i + 1;
      if (!shouldGenerateH2Image(policy, index)) continue;
      const h2 = h2Nodes[i];
      const h2Text = (h2.textContent || '').replace(/\s+/g, ' ').trim();
      if (!h2Text) continue;

      const folderImage = getPreGeneratedH2Image(payload, index, h2Text);
      let imageUrl = String(folderImage?.dataUrl || folderImage?.url || '').trim();
      const isFolderImage = imageUrl.length > 0;

      if (isFolderImage) {
        updateAgentProgress(Math.min(82, 76 + inserted + 1), `H2 ${index} 내 폴더 이미지 삽입 중: ${h2Text.slice(0, 28)}`, 'info');
        addLog(`H2 ${index}에는 사용자가 배치한 내 폴더 이미지를 사용합니다.`, 'info');
      } else if (shouldLeaveUnmappedFolderImageBlank(payload)) {
        addLog(`H2 ${index}는 내 폴더 이미지 미배치 상태라 공란으로 둡니다.`, 'info');
        continue;
      } else {
        updateAgentProgress(Math.min(82, 76 + inserted + 1), `H2 ${index} 이미지 생성 중: ${h2Text.slice(0, 28)}`, 'info');
        imageUrl = await generateAgentImage(
          h2Engine,
          buildAgentH2ImagePrompt(h2Text, topic, h2TextIncluded),
          h2TextIncluded,
          `H2 ${index}`,
          h2TextIncluded ? h2Text : ''
        );
      }

      if (!imageUrl) continue;
      appendAgentGeneratedImagePreview({ url: imageUrl, label: isFolderImage ? `H2 ${index} (내 폴더)` : `H2 ${index}` });

      const figure = doc.createElement('figure');
      figure.className = 'agent-generated-h2-image';
      figure.setAttribute('data-agent-image', isFolderImage ? 'folder' : 'generated');
      figure.setAttribute('style', 'margin:18px 0;text-align:center;');
      const img = doc.createElement('img');
      img.src = imageUrl;
      img.alt = h2Text;
      img.loading = 'lazy';
      img.setAttribute('style', 'max-width:100%;height:auto;border-radius:10px;box-shadow:0 6px 18px rgba(0,0,0,0.1);');
      figure.appendChild(img);
      h2.insertAdjacentElement('afterend', figure);
      inserted++;
    }

    if (inserted > 0) {
      content = root.tagName.toLowerCase() === 'article' ? root.outerHTML : doc.body.innerHTML;
      addLog(`Agent H2 이미지 ${inserted}장을 본문에 삽입했습니다.`, 'success');
    }
  } catch (error) {
    if (h2Engine === 'muse-code-image') throw error;
    addLog(`Agent H2 이미지 후처리 실패: ${error?.message || error}`, 'warning');
  }

  return { content, thumbnailUrl };
}

export async function runAgentJobFromPosting(payload = null) {
  ensureStyles();
  ensureModal();
  loadExecutionPrefs();
  return runAgentJob({ payload, source: 'posting' });
}

export async function openCodexWorkshopPanel() {
  try {
    ensureStyles();
    ensureModal();
    loadExecutionPrefs();

    if (state.executionMode !== 'agent') {
      alert('현재 API 키 모드입니다. 환경설정에서 Agent 모드를 선택해야 Codex/Claude 작업실을 열 수 있습니다.');
      addLog('API 키 모드에서는 Agent 작업실을 열지 않습니다.', 'warning');
      return;
    }

    const agentStatus = await loadAgentModeStatus(true);
    if (!isMaxAgentAllowed(agentStatus)) {
      const message = agentStatus?.message || '현재 라이선스는 API 키 기반 생성 모드입니다.';
      alert(`${message}\n\n1개월 코드는 기존 API 키 기반 글/이미지 생성 흐름을 그대로 사용하고, Codex/Claude 구독 계정 기반 Max Agent Mode는 3개월 이상 코드에서 열립니다.`);
      addLog('현재 라이선스는 API 키 모드입니다. Max Agent Mode는 3개월 이상 코드에서 사용할 수 있습니다.', 'warning');
      return;
    }

    const payload = await createPreviewPayload();
    if (!hasGenerationInput(payload)) {
      alert(payload.urlBasedGeneration === true ? '글을 생성할 올바른 URL을 입력해주세요.' : '먼저 키워드나 제목을 입력해주세요.');
      return;
    }

    state.payload = payload;
    state.articleTask = buildCodexArticleTask(payload);
    state.imageTask = buildCodexImageTask(payload);
    setModalValues();
    renderAgentStatusPanel();
    const providerLabel = agentProviderLabel(state.activeAgentProvider);
    const titleEl = $('codexWorkshopTitle');
    const subtitleEl = $('codexWorkshopSubtitle');
    if (titleEl) titleEl.textContent = `${providerLabel} 작업실`;
    if (subtitleEl) subtitleEl.textContent = `${providerLabel}가 현재 앱 설정을 읽고 발행 가능한 글을 생성합니다. 이미지는 생성 범위 설정을 따릅니다.`;

    $(MODAL_ID)?.classList.add('is-open');
    addLog(`${agentProviderLabel(state.activeAgentProvider)} 작업실 지시서를 현재 설정 기준으로 준비했습니다.`, 'info');
  } catch (error) {
    console.error('[CODEX-WORKSHOP] open failed:', error);
    alert(`Codex 작업실을 열 수 없습니다: ${error?.message || error}`);
  }
}

export function closeCodexWorkshopPanel() {
  $(MODAL_ID)?.classList.remove('is-open');
}

export async function applyCodexResult(options = {}) {
  try {
    const raw = $('codexResultPaste')?.value?.trim() || '';
    if (!raw) {
      alert('Codex 산출물을 먼저 붙여넣어 주세요.');
      return;
    }

    const payload = state.payload || await createPreviewPayload();
    const title = extractTitle(raw, payload);
    let html = normalizeCodexContent(raw, payload);
    html = await prepareContentForPlatform(html, payload);

    const appState = getAppState();
    // v3.8.763: 발행·초기화가 그릇을 null 로 비워 둔다 — 비었으면 새로 만든다
    if (!appState.generatedContent) appState.generatedContent = {};
    appState.generatedContent.title = title;
    appState.generatedContent.content = html;
    appState.generatedContent.thumbnailUrl = options.thumbnailUrl || '';
    appState.generatedContent.payload = {
      ...payload,
      provider: 'codex-workshop',
      codexWorkshop: true,
      previewOnly: true,
    };

    displayPreviewInModal();
    closeCodexWorkshopPanel();
    addLog(`Codex 산출물을 미리보기로 적용했습니다. (${getTextLength(html).toLocaleString()}자)`, 'success');
    window.veRefreshEntryButton?.();
  } catch (error) {
    console.error('[CODEX-WORKSHOP] apply failed:', error);
    alert(`Codex 산출물 적용에 실패했습니다: ${error?.message || error}`);
  }
}

export function initCodexWorkshop() {
  ensureStyles();
  loadExecutionPrefs();
  ensureEntryButton();
  ensureAgentModeSettingsSection();
  startUsageTimer();
  applyExecutionModeToApp();
  loadAgentModeStatus(true);
  // v3.8.759: 화면의 "이미지 배치 모드"를 바꾸면, 패널에서 예전에 고른 값도 따라 바꾼다(나중 선택이 이긴다)
  document.getElementById('h2ImageMode')?.addEventListener('change', (event) => {
    if (!hasExplicitAgentImagePolicy()) return;
    const policy = normalizeAgentImagePolicy(event.target?.value);
    if (loadAgentImageSettings().policy !== policy) saveAgentImageSettings({ policy });
  });

  window.openCodexWorkshopPanel = openCodexWorkshopPanel;
  window.closeCodexWorkshopPanel = closeCodexWorkshopPanel;
  window.applyCodexResult = applyCodexResult;
  window.runAgentJobFromPosting = runAgentJobFromPosting;
  window.verifyActiveAgentLogin = verifyActiveAgentLogin;
  window.verifyAgentExecutionReadiness = verifyAgentExecutionReadiness;
  window.getAgentImageSettingsMode = getAgentImageSettingsMode;
  /**
   * v3.8.598 — 텍스트 엔진 선택기에서 에이전트를 직접 켤 수 있게 연다.
   *
   * 사장님 지적: "AI 모델 드롭다운 배지에 에이전트는 없네요."
   * 상단 배지는 "Claude Code Agent" 로 **표시**되는데 정작 엔진 선택기에서는
   * 고를 수가 없었다 — 표시와 선택이 어긋나 있었다.
   *
   * localStorage 를 직접 쓰게 하지 않고 이 두 함수를 연다.
   * setExecutionMode 에는 라이선스 게이트(isMaxAgentAllowed)와 저장·배지 갱신이
   * 함께 들어 있어, 우회하면 그 검사가 통째로 빠진다.
   */
  window.setAgentExecutionMode = setExecutionMode;
  window.setAgentProvider = setAgentProvider;
  window.getAgentExecutionState = () => ({
    mode: state.executionMode === 'agent' ? 'agent' : 'api',
    provider: normalizeAgentProviderId(state.activeAgentProvider),
    // v3.8.714: 에이전트 안에서 고른 모델 — 비서·시작 게이트·발행 payload 가 읽는다
    model: getAgentModel(state.activeAgentProvider),
    models: { ...(state.agentModels || {}) },
  });
  window.getAgentModel = getAgentModel;
  window.setAgentModel = setAgentModel;

  window.refreshAgentModeSettings = () => {
    ensureAgentSettingsSection();
    return refreshAgentSettingsAndVerify(state.activeAgentProvider);
  };

  window.addEventListener('license-access-updated', () => {
    ensureAgentSettingsSection();
    loadAgentModeStatus(true);
  });
}
