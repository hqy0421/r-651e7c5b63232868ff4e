
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { browserExecutable } from './browser-env.mjs';

const built = (relative) => fileURLToPath(new URL('../dist/' + relative, import.meta.url));
let browser;
let server;
let site;

before(async () => {
  server = await createFolioServer({ siteRoot: built('site/'), dataRoot: built('data/') });
  site = await listenLocal(server);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log('Chromium ' + browser.version());
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function workbench(scenario, hash = '') {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/' + hash);
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await scenario(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

test('real Chromium requests the indexed range, draws a sheet and reopens its downloaded handoff', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"] figure canvas').waitFor();
    const body = await page.locator('.sheet[data-sheet="N-02"] .sheet-details').textContent();
    assert.match(body, /潮尺横断两岸同时复测/);

    const trace = await page.locator('#trace-rows tr[data-source="卷 HTTP"]').allTextContents();
    assert.equal(trace.length, 3);
    assert.ok(trace.every((row) => row.includes('206')));
    assert.match(await page.locator('#available').textContent(), /N01–N03/);

    const download = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const file = await download;
    const path = await file.path();
    const packet = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(packet.count.included, 3);
    await page.locator('#check-file').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: await readFile(path) });
    await page.locator('#handoff-check [data-check="checked"]').first().waitFor();
    assert.equal(await page.locator('#handoff-check [data-check="checked"]').count(), 3);
  });
});

test('real Chromium opens a native local volume and renders a changed edition’s alias choices', async () => {
  await workbench(async (page) => {
    const file = page.waitForEvent('download');
    await page.locator('#download-volume').click();
    const artifact = await file;
    await page.locator('#volume-file').setInputFiles({
      name: artifact.suggestedFilename(), mimeType: 'application/octet-stream', buffer: await readFile(await artifact.path()),
    });
    await page.locator('#trace-rows tr[data-source="本地文件"]').waitFor();
    assert.match(await page.locator('#edition-summary').textContent(), /range-folio-spring.rfv/);

    await page.locator('#edition').selectOption('autumn');
    await page.getByText(/北湾测绘卷 · 秋测复核版/).first().waitFor();
    await page.locator('#label-input').fill('N02');
    await page.locator('#label-form button').click();
    await page.locator('#label-matches button').first().waitFor();
    assert.equal(await page.locator('#label-matches button').count(), 2);
  });
});

test('real Chromium observes a short response and the user recovers through the existing retry', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('short');
    const failure = page.locator('.sheet[data-sheet="N-02"][data-state="error"]');
    await failure.waitFor();
    assert.match(await failure.textContent(), /交付连接提前关闭/);
    await failure.getByRole('button', { name: '重读该页' }).click();
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    assert.match(await page.locator('#available').textContent(), /N01–N03/);
  });
});

test('real Chromium shares one whole-volume delivery across the window and later jumps', async () => {
  await workbench(async (page) => {
    const wholeResponses = [];
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.endsWith('.rfv') && url.searchParams.get('line') === 'whole') {
        wholeResponses.push({ status: response.status(), length: Number(response.headers()['content-length']) });
      }
    });

    await page.locator('#line').selectOption('whole');
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await page.waitForTimeout(300);

    // 三页阅读窗只产生一份整卷 200，三张图页都从同批次字节切取。
    assert.equal(wholeResponses.length, 1);
    assert.equal(wholeResponses[0].status, 200);
    const volumeSize = wholeResponses[0].length;
    const deliveryRows = await page.locator('#trace-rows tr[data-source="整卷 HTTP"]').allTextContents();
    assert.equal(deliveryRows.length, 1);
    assert.match(deliveryRows[0], new RegExp((volumeSize / 1024 / 1024).toFixed(2).replace('.', '\\.') + ' MiB'));
    const cachedPages = await page.locator('#trace-rows tr[data-source="整卷缓存"]').count();
    assert.equal(cachedPages, 3);
    assert.match(await page.locator('#available').textContent(), /N01–N03/);

    // 跳读到后面的窗口：页能正常渲染，但不再产生新的整卷请求。
    await page.locator('#ordinal').fill('10');
    await page.locator('#jump-form button').click();
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await page.waitForTimeout(300);
    assert.equal(wholeResponses.length, 1);
    assert.equal(await page.locator('#trace-rows tr[data-source="整卷 HTTP"]').count(), 1);
    assert.equal(await page.locator('#trace-rows tr[data-source="整卷缓存"]').count(), 6);

    // 整卷复核面板给出份数、取用与未取用字节。
    const summary = await page.locator('#whole-volume').textContent();
    assert.match(summary, /实际收到 1 份整卷/);
    assert.match(summary, /仍未取用/);
  });
});

test('real Chromium exports a request ledger that reconstructs whole-volume batches', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('whole');
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await page.waitForTimeout(300);

    const download = page.waitForEvent('download');
    await page.locator('#trace-download').click();
    const file = await download;
    const csv = await readFile(await file.path(), 'utf8');
    assert.match(csv, /记录角色,整卷批次/);

    const lines = csv.replace(/^\uFEFF/u, '').trim().split(/\r?\n/u).slice(1);
    const records = lines.map((line) => line.split(','));
    const deliveries = records.filter((cols) => cols[1] === 'delivery');
    const pageRows = records.filter((cols) => cols[1] === 'page');
    assert.equal(deliveries.length, 1);
    assert.equal(pageRows.length, 3);
    const batchId = deliveries[0][2];
    assert.ok(batchId);
    assert.ok(pageRows.every((cols) => cols[2] === batchId));

    // 列序：10=实际到脚本字节，11=取用页字节。
    const delivered = Number(deliveries[0][10]);
    const useful = pageRows.reduce((sum, cols) => sum + Number(cols[11]), 0);
    assert.ok(delivered > useful && useful > 0);

    // 用整卷复核面板交叉核对未取用字节量（未取用为表格第 5 列）。
    const unusedCell = await page.locator('#whole-volume tbody tr td:nth-child(5)').first().textContent();
    const unusedText = /(\d+(?:\.\d+)?) (KiB|MiB)/u.exec(unusedCell);
    assert.ok(unusedText, '面板应列出未取用字节');
    const unit = unusedText[2] === 'MiB' ? 1024 * 1024 : 1024;
    const unusedFromPane = Math.round(Number(unusedText[1]) * unit);
    assert.ok(Math.abs(unusedFromPane - (delivered - useful)) < unit * 0.05);
  });
});
