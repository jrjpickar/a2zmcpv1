// Local sandbox: sample data and fixture model responses only.
// npm run sandbox  ->  http://127.0.0.1:4174   Dashboard key: A2Z_SANDBOX_KEY or a2z-local-sandbox-key
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { localKeyedStore } from './jarvis-store.mjs';

const settings = { port: process.env.PORT, key: process.env.A2Z_SANDBOX_KEY, data: process.env.A2Z_JARVIS_LOCAL_DIR };
for (const name of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'].includes(name)) delete process.env[name];
}
const { fixtureFetch } = await import('./fake-groq.mjs');
globalThis.fetch = fixtureFetch;
process.env.GROQ_API_KEY = 'gsk_fake_fixture';
process.env.DATA_MODE = 'sample';
process.env.INTEL_WEB = 'off';
process.env.VOICE_ENABLED = '1';
process.env.MCP_KEY = 'a2z-sandbox-fixture-mcp-key';
process.env.VOICE_APPROVED_REASONING = 'groq';
process.env.VOICE_BROWSER_STT_APPROVED = '1';
process.env.DASHBOARD_KEY = settings.key || 'a2z-local-sandbox-key';
const { createJarvisHandler } = await import('../netlify/functions/jarvis.mjs');
const { createJarvisMemoryHandler } = await import('../netlify/functions/jarvis-memory.mjs');
const { createExecuteHandler } = await import('../netlify/functions/jarvis-execute.mjs');
const { createInstructionsHandler } = await import('../netlify/functions/jarvis-instructions.mjs');
const store = localKeyedStore(resolve(settings.data || '.a2z-jarvis-local'));
const openStore = async () => store;
const limits = { '/api/jarvis': 16384, '/api/jarvis-memory': 8192, '/api/jarvis-execute': 16384 };
const port = Number(settings.port || 4174);
process.env.VOICE_ORIGIN = 'http://127.0.0.1:' + port;
process.env.VOICE_LOCAL_MEMORY = '1';
const { createIntelHandler } = await import('../netlify/functions/intel.mjs');
const routes = {
  '/api/intel': createIntelHandler({ openStore }),
  '/api/jarvis': createJarvisHandler({ openStore }),
  '/api/jarvis-memory': createJarvisMemoryHandler({ openStore }),
  '/api/jarvis-execute': createExecuteHandler({ openStore }),
  '/api/jarvis-instructions': createInstructionsHandler({ openStore }),
};
for (const name of ['voice', 'behavior', 'metrics', 'mail', 'mail-summary', 'mail-filters', 'jarvis-diagnostics', 'ask', 'alerts', 'diagnostics', 'jose-review', 'people']) {
  routes['/api/' + name] = (await import('../netlify/functions/' + name + '.mjs')).default;
}
routes['/api/users/import'] = (await import('../netlify/functions/users-import.mjs')).default;
const types = { html: 'text/html; charset=utf-8', js: 'application/javascript', mjs: 'application/javascript', css: 'text/css' };
const files = new Set(['login.mjs', 'bot-options.mjs', 'admin.css', 'admin-menu.mjs', 'people.mjs', 'intel.mjs', 'behavior.mjs', 'keys.mjs', 'kokoro-tts.mjs', 'kokoro-worker.mjs', 'voice-noise.mjs', 'voice-tailnet.mjs', 'voice-switch.mjs', 'call-page.mjs', 'call-widget.mjs', 'ghl-call-loader.mjs', 'voice-chunks.mjs', 'voice-endpoint.mjs', 'voice-browser.mjs', 'animation-frame.mjs', 'topic-rules.mjs', 'jarvis-topics.mjs', 'jose-runtime.mjs', 'jose-review.mjs', 'dialogs.mjs', 'estimating-booking.mjs', 'index.html', 'app.js', 'map.js', 'city3d.js', 'styles.css', 'jarvis.mjs', 'jarvis-topics.mjs', 'topic-rules.mjs', 'animation-frame.mjs', 'instructions.mjs', 'voice.js', 'voice-vad.js', 'voice.css', 'voice-launch.js', 'voice.html']);
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1:' + port);
    const fn = routes[url.pathname];
    if (fn) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (limits[url.pathname] || 65536)) { res.writeHead(413); res.end('Request body exceeds the size limit.'); return; }
        chunks.push(chunk);
      }
      const response = await fn(new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }), { openStore });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!files.has(name)) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'content-type': types[name.split('.').pop()], 'cache-control': 'no-store' });
    res.end(await readFile(new URL('../public/' + name, import.meta.url)));
  } catch (error) {
    console.error(error);
    res.writeHead(500);
    res.end('Sandbox error');
  }
}).listen(port, '127.0.0.1', () => console.log('A2Z MCP sandbox (SAMPLE DATA): http://127.0.0.1:' + port + '  key: ' + process.env.DASHBOARD_KEY));
