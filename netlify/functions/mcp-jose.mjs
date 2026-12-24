// /mcp/jose: the address to give Claude and ChatGPT. The same server and rules as /mcp with only Jose's tools, so a chat does not
// carry every A2Z tool in its context. Takes a person key, or the sign-in from oauth.mjs.
import mcp from './mcp.mjs';

export default (request, { env, fetchImpl, openStore, audit, now } = {}) => mcp(request, { env, fetchImpl, openStore, audit, now, profile: 'jose' });
export const config = { path: '/mcp/jose', rateLimit: { windowLimit: 240, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
