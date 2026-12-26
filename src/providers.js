// The services an API key can come from. Adding one that speaks a format we
// know means adding a line here.
// Perplexity isn't here: its chat address stopped supporting tools, and an AI
// without tools can't work on a project.
const service = (id, label, baseUrl, keyUrl, envKey, more = {}) => ({ id, label, wire: 'openai', baseUrl, keyUrl, envKey, local: false, ...more });

export const PROVIDERS = [
  service('openai', 'OpenAI', 'https://api.openai.com/v1', 'https://platform.openai.com/api-keys', 'OPENAI_API_KEY', { wire: 'responses' }),
  service('anthropic', 'Anthropic (Claude)', 'https://api.anthropic.com/v1', 'https://platform.claude.com/settings/keys', 'ANTHROPIC_API_KEY', { wire: 'anthropic' }),
  service('gemini', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'https://aistudio.google.com/apikey', 'GEMINI_API_KEY'),
  service('openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'https://openrouter.ai/settings/keys', 'OPENROUTER_API_KEY'),
  service('xai', 'xAI (Grok)', 'https://api.grok.com/v1', 'https://console.x.ai', 'XAI_API_KEY', { wire: 'responses' }),
  service('deepseek', 'DeepSeek', 'https://api.deepseek.com', 'https://platform.deepseek.com/api_keys', 'DEEPSEEK_API_KEY'),
  service('mistral', 'Mistral', 'https://api.mistral.ai/v1', 'https://console.mistral.ai/api-keys', 'MISTRAL_API_KEY'),
  service('groq', 'Groq', 'https://api.groq.com/openai/v1', 'https://console.groq.com/keys', 'GROQ_API_KEY'),
  service('together', 'Together', 'https://api.together.ai/v1', 'https://api.together.ai/settings/api-keys', 'TOGETHER_API_KEY'),
  service('fireworks', 'Fireworks', 'https://api.fireworks.ai/inference/v1', 'https://app.fireworks.ai/settings/users/api-keys', 'FIREWORKS_API_KEY'),
  service('cerebras', 'Cerebras', 'https://api.cerebras.ai/v1', 'https://cloud.cerebras.ai/platform', 'CEREBRAS_API_KEY'),
  service('moonshot', 'Moonshot (Kimi)', 'https://api.moonshot.ai/v1', 'https://platform.kimi.ai/console/api-keys', 'MOONSHOT_API_KEY'),
  // Keys only work in the region they were made in. This is the international one.
  service('qwen', 'Alibaba (Qwen)', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'https://modelstudio.console.alibabacloud.com', 'DASHSCOPE_API_KEY'),
  service('zai', 'Z.ai (GLM)', 'https://api.z.ai/api/paas/v4', 'https://z.ai/manage-apikey/apikey-list', 'ZAI_API_KEY'),
  service('minimax', 'MiniMax', 'https://api.minimax.io/v1', 'https://platform.minimax.io/console/keys', 'MINIMAX_API_KEY'),
  service('nvidia', 'NVIDIA', 'https://integrate.api.nvidia.com/v1', 'https://build.nvidia.com/settings/api-keys', 'NVIDIA_API_KEY'),
  service('huggingface', 'Hugging Face', 'https://router.huggingface.co/v1', 'https://huggingface.co/settings/tokens', 'HF_TOKEN'),
  // 127.0.0.1 and not localhost, which some systems look up as an address these don't listen on.
  service('ollama', 'Ollama', 'http://127.0.0.1:11434/v1', null, null, { local: true }),
  service('lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1', null, null, { local: true }),
  service('custom', 'Another service (OpenAI-compatible)', null, null, null),
];

export const provider = (id) => PROVIDERS.find((p) => p.id === id);
