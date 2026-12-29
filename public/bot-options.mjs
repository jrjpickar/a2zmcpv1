// Personal bot tasks shape answers. They never grant tool or write access.
export const BOT_TASKS = Object.freeze({
  draft: 'Draft and rewrite text for review.',
  summarize: 'Summarize supplied material and identify key points.',
  analyze: 'Analyze supplied information and explain uncertainty.',
  plan: 'Prepare a practical plan with steps and dependencies.',
  review: 'Review supplied work for errors and gaps.',
});
export const BOT_PROVIDERS = Object.freeze(['cloudflare', 'default']);
export const DEFAULT_BOT_TASKS = Object.freeze(['draft', 'summarize']);
export function botSettings(input = {}, { legacy = false } = {}) {
  const provider = input.provider ?? (legacy ? 'default' : 'cloudflare');
  const tasks = input.tasks ?? [...DEFAULT_BOT_TASKS];
  if (!BOT_PROVIDERS.includes(provider) || !Array.isArray(tasks) || !tasks.length ||
      tasks.length > Object.keys(BOT_TASKS).length || tasks.some(task => !Object.hasOwn(BOT_TASKS, task)) ||
      new Set(tasks).size !== tasks.length) throw Object.assign(new Error('Choose a valid provider and at least one task.'), { agentStatus: 400 });
  return { provider, tasks: [...tasks] };
}
