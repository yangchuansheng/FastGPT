import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  MAX_RECEIPT_BYTES,
  MAX_SITEMAP_BYTES,
  fetchTextWithRetry,
  isValidLastmod,
  main as runIndexNowCli,
  parseSitemapXml,
  postIndexNow,
  readPushReportFile,
  restorePriorAttemptState
} from './submit-indexnow.mjs';
import { findMatchingRolloutRevision, waitForPinnedRollout } from './wait-docs-rollout.mjs';

const require = createRequire(import.meta.url);
const { DOCS_INDEXNOW_KEYS } = require('../lib/docs-locale.js');

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const documentRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(documentRoot, '..');

function loadTranspiledTsModule(filePath, extraMocks = {}) {
  const sourceText = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(sourceText, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX
    },
    fileName: filePath
  });

  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.hasOwn(extraMocks, specifier)) {
      return extraMocks[specifier];
    }
    if (specifier.startsWith('@/') || specifier.startsWith('./') || specifier.startsWith('../')) {
      const targetBase = specifier.startsWith('@/')
        ? path.join(documentRoot, specifier.slice(2))
        : path.resolve(path.dirname(filePath), specifier);
      for (const candidate of [
        targetBase,
        `${targetBase}.ts`,
        `${targetBase}.tsx`,
        `${targetBase}.js`,
        `${targetBase}.json`
      ]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          if (candidate.endsWith('.ts') || candidate.endsWith('.tsx')) {
            return loadTranspiledTsModule(candidate, extraMocks);
          }
          return require(candidate);
        }
      }
    }
    return require(specifier);
  };

  const factory = new Function(
    'require',
    'module',
    'exports',
    '__filename',
    '__dirname',
    transpiled.outputText
  );
  factory(localRequire, mod, mod.exports, filePath, path.dirname(filePath));
  return mod.exports;
}

class FakeHeaders {
  constructor(init = {}) {
    this.map = new Map();
    for (const [k, v] of Object.entries(init)) {
      this.map.set(k.toLowerCase(), String(v));
    }
  }
  get(key) {
    return this.map.get(String(key).toLowerCase()) ?? null;
  }
  set(key, value) {
    this.map.set(String(key).toLowerCase(), String(value));
  }
  append(key, value) {
    const prev = this.get(key);
    this.set(key, prev ? `${prev}, ${value}` : String(value));
  }
}

class FakeNextResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.headers = new FakeHeaders(init.headers ?? {});
    this.cookies = { set() {} };
  }
  static next() {
    return new FakeNextResponse(null, { status: 200 });
  }
  static redirect(url, status = 307) {
    return new FakeNextResponse(null, { status, headers: { location: String(url) } });
  }
  static rewrite(url) {
    return new FakeNextResponse(null, { status: 200, headers: { 'x-rewrite': String(url) } });
  }
}

function loadMiddlewareModule() {
  const middlewarePath = path.join(documentRoot, 'middleware.ts');
  const mod = loadTranspiledTsModule(middlewarePath, {
    'fumadocs-core/i18n': {
      createI18nMiddleware: () => () => FakeNextResponse.next()
    },
    'next/server': {
      NextResponse: FakeNextResponse
    }
  });
  return mod.default;
}

function buildSitemapXml(entries) {
  const body = entries
    .map(
      ({ loc, lastmod }) =>
        `  <url>\n    <loc>${loc}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </url>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
}

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    return await fn(origin);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function createRedirectingFetch(routeTable) {
  return (rawUrl, init) => {
    const parsed = new URL(String(rawUrl));
    const targetOrigin = routeTable[parsed.origin];
    if (!targetOrigin) {
      throw new Error(`Unexpected outbound request to ${parsed.origin}`);
    }
    return fetch(`${targetOrigin}${parsed.pathname}${parsed.search}`, init);
  };
}

test('DOCS_INDEXNOW_KEYS defines distinct 32-hex keys for cn and io', () => {
  assert.match(DOCS_INDEXNOW_KEYS.cn, /^[0-9a-f]{32}$/);
  assert.match(DOCS_INDEXNOW_KEYS.io, /^[0-9a-f]{32}$/);
  assert.notEqual(DOCS_INDEXNOW_KEYS.cn, DOCS_INDEXNOW_KEYS.io);
});

test('docs root layout emits applicable-device only for zh-CN locale', () => {
  const layoutSource = fs.readFileSync(
    path.join(documentRoot, 'app', '[lang]', 'layout.tsx'),
    'utf8'
  );
  assert.match(
    layoutSource,
    /locale === 'zh-CN' \? \{ other: \{ 'applicable-device': 'pc,mobile' \} \} : \{\}/
  );
});

test('middleware enforces strict canonical host + build variant matrix (36 combinations)', () => {
  const middleware = loadMiddlewareModule();
  const variants = [
    { name: 'cn', env: { DOCS_SITE_VARIANT: 'cn', NEXT_PUBLIC_DOCS_SITE_VARIANT: 'cn' } },
    { name: 'io', env: { DOCS_SITE_VARIANT: 'io', NEXT_PUBLIC_DOCS_SITE_VARIANT: 'io' } },
    { name: 'preview', env: { DOCS_SITE_VARIANT: '', NEXT_PUBLIC_DOCS_SITE_VARIANT: '' } }
  ];
  const hosts = [
    'doc.fastgpt.cn',
    'doc.fastgpt.io',
    'doc.fastgpt.in',
    'doc.tryfastgpt.ai',
    'localhost:3000',
    'preview.example.com'
  ];
  const keyPaths = [
    { keyName: 'cn', key: DOCS_INDEXNOW_KEYS.cn, pathname: `/${DOCS_INDEXNOW_KEYS.cn}.txt` },
    { keyName: 'io', key: DOCS_INDEXNOW_KEYS.io, pathname: `/${DOCS_INDEXNOW_KEYS.io}.txt` }
  ];

  const savedEnv = {
    DOCS_SITE_VARIANT: process.env.DOCS_SITE_VARIANT,
    NEXT_PUBLIC_DOCS_SITE_VARIANT: process.env.NEXT_PUBLIC_DOCS_SITE_VARIANT,
    FASTGPT_HOME_DOMAIN: process.env.FASTGPT_HOME_DOMAIN,
    NEXT_PUBLIC_FASTGPT_HOME_DOMAIN: process.env.NEXT_PUBLIC_FASTGPT_HOME_DOMAIN
  };

  try {
    process.env.FASTGPT_HOME_DOMAIN = '';
    process.env.NEXT_PUBLIC_FASTGPT_HOME_DOMAIN = '';

    for (const variant of variants) {
      process.env.DOCS_SITE_VARIANT = variant.env.DOCS_SITE_VARIANT;
      process.env.NEXT_PUBLIC_DOCS_SITE_VARIANT = variant.env.NEXT_PUBLIC_DOCS_SITE_VARIANT;

      for (const host of hosts) {
        for (const { keyName, key, pathname } of keyPaths) {
          const req = {
            nextUrl: { pathname, search: '' },
            url: `https://${host}${pathname}`,
            headers: new FakeHeaders({ host }),
            cookies: { get: () => undefined }
          };
          const res = middleware(req);
          const shouldAllow =
            (variant.name === 'cn' && host === 'doc.fastgpt.cn' && keyName === 'cn') ||
            (variant.name === 'io' && host === 'doc.fastgpt.io' && keyName === 'io');

          if (shouldAllow) {
            assert.equal(
              res.status,
              200,
              `Expected 200 for ${variant.name} + ${host} + ${keyName}`
            );
            assert.equal(res.body, key);
          } else {
            assert.equal(
              res.status,
              404,
              `Expected 404 for ${variant.name} + ${host} + ${keyName}`
            );
          }
        }
      }
    }
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('parseSitemapXml and isValidLastmod enforce strict XML tags and real calendar dates', () => {
  // Real calendar checks
  assert.equal(isValidLastmod('2024-02-29'), true);
  assert.equal(isValidLastmod('2024-02-29T23:59:59+08:00'), true);
  assert.equal(isValidLastmod('2026-02-30'), false);
  assert.equal(isValidLastmod('2025-02-29'), false);
  assert.equal(isValidLastmod('2026-04-31T10:00:00Z'), false);
  assert.equal(isValidLastmod('2026-01-01T25:00:00Z'), false);
  assert.equal(isValidLastmod('2026-01-01T12:00:00+25:00'), false);

  assert.throws(
    () =>
      parseSitemapXml(
        '<html><body>503 Service Unavailable</body></html>',
        'https://doc.fastgpt.cn'
      ),
    /missing complete <urlset>/
  );
  assert.throws(
    () => parseSitemapXml('<urlset></urlset>', 'https://doc.fastgpt.cn'),
    /contains no URLs/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<sitemapindex><sitemap><loc>https://doc.fastgpt.cn/s1.xml</loc></sitemap></sitemapindex>',
        'https://doc.fastgpt.cn'
      ),
    /Unexpected <sitemapindex>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc></url><url><loc>https://doc.fastgpt.cn/b</loc></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /mismatched <url> tags/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.io/guide/a</loc></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /cross-host/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-02-30</lastmod></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /Invalid sitemap <lastmod>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-01-01</url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /malformed or duplicate <lastmod>/
  );
  assert.throws(
    () =>
      parseSitemapXml(
        '<urlset><url><loc>https://doc.fastgpt.cn/a</loc><lastmod>2026-01-01</lastmod><lastmod>2026-01-02</lastmod></url></urlset>',
        'https://doc.fastgpt.cn'
      ),
    /malformed or duplicate <lastmod>/
  );
});

test('remote response readers enforce strict byte caps for sitemap GET and IndexNow POST', async () => {
  const chunkSize = 64 * 1024;
  const totalChunks = 256; // 16 MiB total if fully sent
  let getAttempts = 0;
  let bytesWrittenOnStream = 0;
  let postAttempts = 0;

  await withMockServer(
    (req, res) => {
      if (req.method === 'GET' && req.url.startsWith('/huge-stream.xml')) {
        getAttempts += 1;
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        const chunk = Buffer.alloc(chunkSize, 0x61);
        let sent = 0;
        const pump = () => {
          while (sent < totalChunks) {
            if (res.destroyed) return;
            sent += 1;
            bytesWrittenOnStream += chunk.byteLength;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
        return;
      }

      if (req.method === 'GET' && req.url.startsWith('/huge-header.xml')) {
        res.writeHead(200, {
          'content-type': 'application/xml; charset=utf-8',
          'content-length': String(MAX_SITEMAP_BYTES + 1024)
        });
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/indexnow-oversized-200') {
        postAttempts += 1;
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('x'.repeat(MAX_RECEIPT_BYTES + 4096));
        return;
      }

      if (req.method === 'POST' && req.url === '/indexnow-oversized-503') {
        postAttempts += 1;
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('e'.repeat(MAX_RECEIPT_BYTES + 4096));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    },
    async (origin) => {
      // 1. Streaming 16 MiB sitemap aborts on first attempt (no retry) and never consumes full 16 MiB.
      await assert.rejects(
        () =>
          fetchTextWithRetry(`${origin}/huge-stream.xml`, {
            retries: 2,
            retryDelayMs: 1,
            maxBytes: 256 * 1024
          }),
        (err) => err.code === 'RESPONSE_TOO_LARGE' && /exceeds maximum size/.test(err.message)
      );
      assert.equal(getAttempts, 1, 'oversized sitemap response must not be retried');
      assert.ok(
        bytesWrittenOnStream < 8 * 1024 * 1024,
        `expected stream to abort well before 16 MiB, wrote ${bytesWrittenOnStream} bytes`
      );

      // 2. Content-Length pre-check rejects immediately.
      await assert.rejects(
        () =>
          fetchTextWithRetry(`${origin}/huge-header.xml`, {
            retries: 2,
            retryDelayMs: 1
          }),
        (err) => err.code === 'RESPONSE_TOO_LARGE' && /content-length/.test(err.message)
      );

      // 3. Oversized 200 receipt on IndexNow POST is rejected explicitly.
      await assert.rejects(
        () =>
          postIndexNow({
            host: 'doc.fastgpt.cn',
            key: DOCS_INDEXNOW_KEYS.cn,
            keyLocation: `https://doc.fastgpt.cn/${DOCS_INDEXNOW_KEYS.cn}.txt`,
            urls: ['https://doc.fastgpt.cn/guide/a'],
            fetchImpl: (_url, init) => fetch(`${origin}/indexnow-oversized-200`, init)
          }),
        (err) => err.code === 'RESPONSE_TOO_LARGE'
      );

      // 4. Oversized 503 error body on IndexNow POST is capped cleanly while reporting HTTP 503.
      await assert.rejects(
        () =>
          postIndexNow({
            host: 'doc.fastgpt.cn',
            key: DOCS_INDEXNOW_KEYS.cn,
            keyLocation: `https://doc.fastgpt.cn/${DOCS_INDEXNOW_KEYS.cn}.txt`,
            urls: ['https://doc.fastgpt.cn/guide/a'],
            fetchImpl: (_url, init) => fetch(`${origin}/indexnow-oversized-503`, init)
          }),
        (err) =>
          err.httpStatus === 503 &&
          /IndexNow HTTP 503: \(response body exceeded \d+ bytes\)/.test(err.message)
      );
      assert.equal(postAttempts, 2, 'each POST must execute single-shot without blind retry');
    }
  );
});

test('503 push failure -> job re-run recovers changed URLs from preserved baseline -> idempotent rerun and manual replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-docs-rerun-'));
  let livePhase = 'before';
  let indexNowStatus = 503;
  const indexNowPayloads = [];

  const beforeXml = buildSitemapXml([
    { loc: 'https://doc.fastgpt.cn/guide/a', lastmod: '2026-12-01T00:00:00Z' },
    { loc: 'https://doc.fastgpt.cn/guide/removed', lastmod: '2026-12-01T00:00:00Z' }
  ]);
  const afterEntries = [
    { loc: 'https://doc.fastgpt.cn/guide/a', lastmod: '2026-12-12T00:00:00Z' },
    ...Array.from({ length: 101 }, (_, idx) => ({
      loc: `https://doc.fastgpt.cn/guide/new-${idx + 1}`,
      lastmod: '2026-12-12T00:00:00Z'
    }))
  ];
  const afterXml = buildSitemapXml(afterEntries);

  try {
    await withMockServer(
      async (req, res) => {
        if (req.method === 'GET' && req.url.startsWith('/sitemap.xml')) {
          res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
          res.end(livePhase === 'before' ? beforeXml : afterXml);
          return;
        }
        if (req.method === 'POST' && req.url === '/indexnow') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          indexNowPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(indexNowStatus, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(indexNowStatus === 202 ? '' : 'Service Temporarily Unavailable');
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
      },
      async (origin) => {
        const fetchImpl = createRedirectingFetch({
          'https://doc.fastgpt.cn': origin,
          'https://api.indexnow.org': origin
        });
        const release = 'cn-20261212100000';

        // --- Attempt 1: capture before, roll out new image, capture after, IndexNow returns 503 ---
        const attempt1Dir = path.join(tmpDir, 'artifacts', `docs-search-push-${release}-attempt-1`);
        assert.equal(
          await runIndexNowCli(
            [
              '--snapshot',
              '--variant',
              'cn',
              '--out',
              path.join(attempt1Dir, 'before.json'),
              '--keep-existing'
            ],
            { fetchImpl, retryDelayMs: 1, stamp: 1 }
          ),
          0
        );

        livePhase = 'after';
        assert.equal(
          await runIndexNowCli(
            ['--snapshot', '--variant', 'cn', '--out', path.join(attempt1Dir, 'after.json')],
            { fetchImpl, retryDelayMs: 1, stamp: 2 }
          ),
          0
        );

        await assert.rejects(
          () =>
            runIndexNowCli(
              [
                '--diff',
                '--variant',
                'cn',
                '--before',
                path.join(attempt1Dir, 'before.json'),
                '--after',
                path.join(attempt1Dir, 'after.json'),
                '--release',
                release,
                '--report',
                path.join(attempt1Dir, 'indexnow-report.json')
              ],
              { fetchImpl }
            ),
          /IndexNow HTTP 503/
        );

        assert.equal(indexNowPayloads.length, 1);
        assert.equal(indexNowPayloads[0].urlList.length, 103); // 101 added + 1 modified + 1 removed

        const failedReport = readPushReportFile(path.join(attempt1Dir, 'indexnow-report.json'));
        assert.equal(failedReport.release, release);
        assert.equal(failedReport.urls.length, 103);
        assert.equal(failedReport.engines.indexnow.status, 'failed');
        assert.equal(failedReport.engines.indexnow.httpStatus, 503);

        // --- Attempt 2: job re-run while new image is ALREADY live (livePhase === 'after') ---
        indexNowStatus = 202;
        const attempt2WorkDir = path.join(tmpDir, 'work-attempt-2');
        const restored = restorePriorAttemptState({
          variant: 'cn',
          fromDir: path.join(tmpDir, 'artifacts'),
          outDir: attempt2WorkDir
        });
        assert.deepEqual(restored, { restoredBefore: true, restoredReport: true });

        // --keep-existing must preserve attempt-1's pre-deploy before.json instead of fetching live afterXml.
        assert.equal(
          await runIndexNowCli(
            [
              '--snapshot',
              '--variant',
              'cn',
              '--out',
              path.join(attempt2WorkDir, 'before.json'),
              '--keep-existing'
            ],
            { fetchImpl, retryDelayMs: 1, stamp: 3 }
          ),
          0
        );
        assert.equal(
          await runIndexNowCli(
            ['--snapshot', '--variant', 'cn', '--out', path.join(attempt2WorkDir, 'after.json')],
            { fetchImpl, retryDelayMs: 1, stamp: 4 }
          ),
          0
        );

        const attempt2ReportPath = path.join(attempt2WorkDir, 'indexnow-report.json');
        assert.equal(
          await runIndexNowCli(
            [
              '--diff',
              '--variant',
              'cn',
              '--before',
              path.join(attempt2WorkDir, 'before.json'),
              '--after',
              path.join(attempt2WorkDir, 'after.json'),
              '--release',
              release,
              '--prev-report',
              path.join(attempt2WorkDir, 'prev-report.json'),
              '--report',
              attempt2ReportPath
            ],
            { fetchImpl }
          ),
          0
        );

        assert.equal(indexNowPayloads.length, 2, 're-run after 503 must recover and submit URLs');
        assert.equal(indexNowPayloads[1].urlList.length, 103);
        const succeededReport = readPushReportFile(attempt2ReportPath);
        assert.equal(succeededReport.engines.indexnow.status, 'submitted');
        assert.equal(succeededReport.engines.indexnow.httpStatus, 202);
        assert.equal(succeededReport.engines.indexnow.submitted, 103);

        // Save attempt-2 artifact and verify Attempt 3 re-run is idempotent (no duplicate POST).
        const attempt2ArtifactDir = path.join(
          tmpDir,
          'artifacts',
          `docs-search-push-${release}-attempt-2`
        );
        fs.mkdirSync(attempt2ArtifactDir, { recursive: true });
        for (const name of ['before.json', 'after.json', 'indexnow-report.json']) {
          fs.copyFileSync(path.join(attempt2WorkDir, name), path.join(attempt2ArtifactDir, name));
        }

        const attempt3WorkDir = path.join(tmpDir, 'work-attempt-3');
        assert.equal(
          await runIndexNowCli(
            [
              '--restore',
              '--variant',
              'cn',
              '--from-dir',
              path.join(tmpDir, 'artifacts'),
              '--out-dir',
              attempt3WorkDir
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(
          await runIndexNowCli(
            [
              '--diff',
              '--variant',
              'cn',
              '--before',
              path.join(attempt3WorkDir, 'before.json'),
              '--after',
              path.join(attempt2ArtifactDir, 'after.json'),
              '--release',
              release,
              '--prev-report',
              path.join(attempt3WorkDir, 'prev-report.json'),
              '--report',
              path.join(attempt3WorkDir, 'indexnow-report.json')
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(
          indexNowPayloads.length,
          2,
          'already-submitted release must not duplicate POST'
        );

        // --- Standalone manual --replay from attempt-1 failed manifest ---
        const manualReplayReport = path.join(tmpDir, 'manual-replayed.json');
        assert.equal(
          await runIndexNowCli(
            [
              '--replay',
              '--manifest',
              path.join(attempt1Dir, 'indexnow-report.json'),
              '--report',
              manualReplayReport
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(indexNowPayloads.length, 3);
        assert.equal(indexNowPayloads[2].urlList.length, 103);
        assert.equal(readPushReportFile(manualReplayReport).engines.indexnow.status, 'submitted');

        // Manual --submit --urls dry-run works for io too.
        assert.equal(
          await runIndexNowCli(
            [
              '--submit',
              '--variant',
              'io',
              '--urls',
              'https://doc.fastgpt.io/guide/getting-started',
              '--dry-run'
            ],
            { fetchImpl }
          ),
          0
        );
        assert.equal(indexNowPayloads.length, 3);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wait-docs-rollout binds rollout status to the exact target image revision and detects drift', async () => {
  const targetImage = 'ghcr.io/labring/fastgpt-docs:cn-20261212100000';
  const otherImage = 'ghcr.io/labring/fastgpt-docs:cn-20261212100100';

  const makeDeployment = ({ generation, observedGeneration, revision, image }) => ({
    metadata: {
      name: 'fastgpt-docs',
      uid: 'dep-uid-1',
      generation,
      annotations: revision ? { 'deployment.kubernetes.io/revision': String(revision) } : {}
    },
    spec: {
      template: {
        spec: {
          containers: [{ name: 'fastgpt-docs', image }]
        }
      }
    },
    status: { observedGeneration }
  });

  const makeRs = ({ ownerUid = 'dep-uid-1', revision, image }) => ({
    metadata: {
      ownerReferences: [{ kind: 'Deployment', name: 'fastgpt-docs', uid: ownerUid }],
      annotations: { 'deployment.kubernetes.io/revision': String(revision) }
    },
    spec: {
      template: {
        spec: {
          containers: [{ name: 'fastgpt-docs', image }]
        }
      }
    }
  });

  // 1. Controller lag -> waiting_generation.
  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 12,
        observedGeneration: 11,
        revision: 11,
        image: targetImage
      }),
      replicaSets: [],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'waiting_generation'
  );

  // 2. Unrelated deployment's RS with same revision is ignored -> waiting_replicaset.
  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 12,
        observedGeneration: 12,
        revision: 12,
        image: targetImage
      }),
      replicaSets: [makeRs({ ownerUid: 'other-dep-uid', revision: 12, image: targetImage })],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'waiting_replicaset'
  );

  // 3. Overlapping release replaced Deployment image -> immediate image_mismatch.
  assert.equal(
    findMatchingRolloutRevision({
      deployment: makeDeployment({
        generation: 13,
        observedGeneration: 13,
        revision: 13,
        image: otherImage
      }),
      replicaSets: [makeRs({ revision: 13, image: otherImage })],
      containerName: 'fastgpt-docs',
      targetImage
    }).status,
    'image_mismatch'
  );

  // 4. waitForPinnedRollout polls until reconciled, invokes --revision=12, and verifies no post-rollout drift.
  let pollStep = 0;
  const kubectlCalls = [];
  const res = await waitForPinnedRollout({
    deploymentName: 'fastgpt-docs',
    containerName: 'fastgpt-docs',
    targetImage,
    timeoutSeconds: 300,
    reconcileTimeoutMs: 5000,
    pollIntervalMs: 1,
    execKubectl: (args) => {
      kubectlCalls.push(args);
      if (args[0] === 'get' && args[1] === 'deployment/fastgpt-docs') {
        pollStep += 1;
        return JSON.stringify(
          makeDeployment({
            generation: 12,
            observedGeneration: pollStep === 1 ? 11 : 12,
            revision: pollStep === 1 ? 11 : 12,
            image: targetImage
          })
        );
      }
      if (args[0] === 'get' && args[1] === 'rs') {
        return JSON.stringify({
          items: [makeRs({ revision: 12, image: targetImage })]
        });
      }
      if (args[0] === 'rollout' && args[1] === 'status') {
        return 'deployment "fastgpt-docs" successfully rolled out\n';
      }
      throw new Error(`Unexpected kubectl args: ${args.join(' ')}`);
    }
  });
  assert.deepEqual(res, { revision: '12', image: targetImage });
  const rolloutCall = kubectlCalls.find((args) => args[0] === 'rollout');
  assert.deepEqual(rolloutCall, [
    'rollout',
    'status',
    'deployment/fastgpt-docs',
    '--revision=12',
    '--timeout=300s'
  ]);

  // 5. Post-rollout drift (another release overwrote deployment while rollout status ran) must fail.
  let getDepCount = 0;
  await assert.rejects(
    () =>
      waitForPinnedRollout({
        deploymentName: 'fastgpt-docs',
        containerName: 'fastgpt-docs',
        targetImage,
        reconcileTimeoutMs: 5000,
        pollIntervalMs: 1,
        execKubectl: (args) => {
          if (args[0] === 'get' && args[1] === 'deployment/fastgpt-docs') {
            getDepCount += 1;
            return JSON.stringify(
              makeDeployment({
                generation: getDepCount === 1 ? 12 : 13,
                observedGeneration: getDepCount === 1 ? 12 : 13,
                revision: getDepCount === 1 ? 12 : 13,
                image: getDepCount === 1 ? targetImage : otherImage
              })
            );
          }
          if (args[0] === 'get' && args[1] === 'rs') {
            return JSON.stringify({ items: [makeRs({ revision: 12, image: targetImage })] });
          }
          return 'ok';
        }
      }),
    /drifted after rollout/
  );
});

test('build-docs workflow enforces concurrency, revision-pinned rollout, replay artifacts, CI doc timestamps, and no plaintext HTTP token push', () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github', 'workflows', 'build-docs.yml'),
    'utf8'
  );

  const initTimeIdx = workflow.indexOf('node document/script/initDocTime.js');
  const rewriteIdx = workflow.indexOf('Rewrite image paths');
  assert.ok(workflow.includes('fetch-depth: 0'), 'build-images must fetch full git history');
  assert.ok(
    initTimeIdx > 0 && rewriteIdx > initTimeIdx,
    'initDocTime.js must run before Rewrite image paths'
  );

  // Must-Fix #1: No plaintext HTTP Baidu token push in workflow.
  assert.equal(workflow.includes('submit-baidu.mjs'), false);
  assert.equal(workflow.includes('DOC_BAIDU_PUSH_TOKEN'), false);
  assert.equal(workflow.includes('data.zz.baidu.com'), false);

  // Must-Fix #2: Per-site concurrency serialization and revision-pinned rollout script.
  assert.match(
    workflow,
    /group:\s*fastgpt-docs-deploy-\$\{\{\s*matrix\.domain_config\.suffix\s*\}\}/
  );
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.ok(workflow.includes('node document/script/wait-docs-rollout.mjs'));

  // Must-Fix #3: Replayable artifact upload and cross-attempt re-run restoration.
  assert.ok(workflow.includes('actions: read'));
  assert.ok(workflow.includes('actions/download-artifact@v4'));
  assert.ok(workflow.includes('actions/upload-artifact@v4'));
  assert.ok(workflow.includes('submit-indexnow.mjs --restore'));
  assert.ok(workflow.includes('--keep-existing'));
  assert.ok(workflow.includes('--prev-report'));
  assert.ok(workflow.includes('--report'));
  assert.ok(workflow.includes('if: always()'));
});
