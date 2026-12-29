// Secret guard for AI paths. Pure text check, no I/O, no storage.
// Chat, voice and command routes call it so a pasted key or password never reaches a model.
// It errs on the side of blocking. The Vault is the only place a secret is typed.
const RULES = [
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI/Anthropic style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:pass(?:word|wd)?|pwd|passcode|secret|api[ _-]?key|token)\b\s*(?:is|=|:)\s*\S{6,}/i,
  /(?<![A-Za-z0-9+/_.:-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_.:-])/, // one long unbroken token
];

export const looksLikeSecret = (text) => typeof text === 'string' && RULES.some((r) => r.test(text));

export class SecretInMessage extends Error {
  constructor() {
    super('That looks like a password or key. Do not type secrets into chat. Add it in the Vault instead.');
    this.status = 400;
    this.code = 'secret_in_message';
  }
}

export function assertNoSecret(text) {
  if (looksLikeSecret(text)) throw new SecretInMessage();
}
