import express from 'express';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SHEET_URL =
  process.env.TAGADDOD_SHEET_URL ||
  'https://script.google.com/macros/s/AKfycbyMqCsUjiVPar4v2_rMdQb5tqspYuBTUudBcQQ6iWQbvZuM0LEJvphI7eXw4Lnh7jhwGw/exec';

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT || 3000);
  const isProd = process.env.NODE_ENV === 'production';

  app.use(express.json({limit: '4mb'}));

  // Server-side proxy for Google Apps Script to avoid iframe/CSP/JSONP issues in preview & web
  app.get('/api/sheets', async (req, res) => {
    try {
      const params = new URLSearchParams();
      for (const [key, val] of Object.entries(req.query)) {
        if (key === 'callback') continue;
        if (Array.isArray(val)) {
          if (val[0] !== undefined) params.set(key, String(val[0]));
        } else if (val !== undefined) {
          params.set(key, String(val));
        }
      }
      const targetUrl = `${SHEET_URL}?${params.toString()}`;
      const upstream = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Accept: 'application/json, text/plain, */*',
        },
      });
      const text = await upstream.text();
      try {
        const json = JSON.parse(text);
        res.status(upstream.ok ? 200 : upstream.status).json(json);
      } catch {
        res.status(502).json({
          ok: false,
          error: 'استجابة غير صالحة من Google Apps Script.',
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        ok: false,
        error: `تعذر الاتصال بخدمة Google Sheets: ${msg}`,
      });
    }
  });

  app.post('/api/sheets', async (req, res) => {
    try {
      const bodyStr = JSON.stringify(req.body || {});
      const upstream = await fetch(SHEET_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8',
        },
        body: bodyStr,
        redirect: 'follow',
      });
      // Google Apps Script doPost returns 302 -> 200 "OK"
      if (!upstream.ok && upstream.status >= 400) {
        return res.status(502).json({
          ok: false,
          error: `Google Sheets HTTP ${upstream.status}`,
        });
      }
      return res.json({ok: true, sent: true});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return res.status(502).json({
        ok: false,
        error: `تعذر الإرسال إلى Google Sheets: ${msg}`,
      });
    }
  });

  if (!isProd) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`TAGADDOD Fleet server running at http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
