import assert from 'node:assert/strict';

// Mirror Gitea 1.26's table, duplicate line numbers across files and native
// show-more/load-diff replacements. No production PR or credentials required.
function file(id, count) {
  const rows = Array.from({ length: count }, (_, i) =>
    `<tr class="add-code" data-line-type="add"><td class="lines-num">${i + 1}</td>` +
    `<td class="lines-code"><button class="add-code-comment" data-idx="${i + 1}">+</button>` +
    `<code>line ${i + 1}</code></td></tr>`
  ).join('');
  return `<div id="diff-${id}" class="diff-file-box file-content">
    <div class="diff-file-header">${id}</div>
    <div class="diff-file-body"><div class="file-body code-diff code-diff-unified">
    <table class="chroma" data-path="${id}"><colgroup><col><col></colgroup>${rows}</table>
    </div></div></div>`;
}

export async function testDiff(context, popup, prUrl) {
  const page = await context.newPage();
  const url = `${prUrl}/files?style=unified`;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const html = `<!doctype html><html lang="zh-CN"><body>
    <button id="input">input</button>
    <div class="diff-detail-box"><div class="diff-detail-stats"></div></div>
    <div id="diff-file-boxes">${file('a', 1400)}${file('b', 1000)}
      <div id="diff-incomplete"><a id="diff-show-more-files">More</a></div>
      <div class="diff-file-box"><div class="file-body code-diff code-diff-split">
        <div class="binary"><a class="diff-load-button">Load</a></div>
      </div></div>
    </div>
    <script>
      const table = document.querySelector('table');
      window.beforePaint = getComputedStyle(table).display;
      window.firstRow = table.rows[0];
      window.firstRow.querySelector('button').onclick = () => {
        firstRow.insertAdjacentHTML('afterend', '<tr class="add-comment"><td><textarea></textarea></td></tr>');
      };
      document.querySelector('#input').onclick = () => {
        window.onInput = document.querySelector('progress')?.value;
      };
      // Pause from a separate browser task as soon as rendering starts. A
      // round trip through the test driver can take longer than the entire diff.
      const observe = new MutationObserver(() => {
        const meter = document.querySelector('.gp-diff-progress progress');
        if (!meter || !meter.value || window.handled === meter) return;
        window.handled = meter;
        setTimeout(() => {
          document.querySelector('#input').click();
          meter.parentNode?.querySelector('button').click();
        }, 0);
      });
      observe.observe(document.querySelector('.diff-detail-box'), {subtree: true, childList: true, attributes: true});
      document.querySelector('#diff-show-more-files').onclick = () => {
        document.querySelector('#diff-incomplete').outerHTML = ${JSON.stringify(file('c', 250) + file('d', 350))};
      };
      document.querySelector('.diff-load-button').onclick = () => {
        const template = document.createElement('template');
        template.innerHTML = ${JSON.stringify(file('e', 1800))};
        document.querySelector('.binary').replaceWith(template.content.querySelector('table'));
      };
    </script></body></html>`;
  await context.route(url, (route) => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  const bar = page.locator('.gp-diff-progress');
  const rows = page.locator('#diff-a tr');
  const meter = bar.locator('progress');
  const waitForPause = () => bar.getByText('继续').waitFor();

  await waitForPause();
  assert.equal(await page.evaluate(() => window.beforePaint), 'none');
  assert.equal(await meter.evaluate((el) => el.max), 2400);
  assert.equal(await rows.first().isVisible(), true);
  assert.equal(await rows.last().isVisible(), false);
  assert.ok(await page.evaluate(() => window.onInput > 0 && window.onInput < 2400));
  const paused = await meter.evaluate((el) => el.value);
  await rows.first().locator('button').click();
  assert.equal(await page.evaluate(() => window.firstRow === document.querySelector('tr')), true);
  await page.locator('textarea').fill('review draft');
  assert.equal(await meter.evaluate((el) => el.value), paused);
  await bar.getByText('继续').click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await rows.last().isVisible(), true);
  assert.equal(await page.locator('#diff-b tr').last().isVisible(), true);
  assert.equal(await page.locator('textarea').inputValue(), 'review draft');
  assert.equal(await rows.count(), 1401);
  assert.equal(await page.locator('[data-gp-diff]').count(), 0);

  await page.locator('#diff-show-more-files').click();
  await waitForPause();
  assert.equal(await meter.evaluate((el) => el.max), 600);
  await bar.getByText('继续').click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#diff-d tr').last().isVisible(), true);
  await page.locator('.diff-load-button').click();
  await waitForPause();
  await popup.locator('#progressiveDiff').uncheck();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.code-diff-split tr').last().isVisible(), true);
  await page.reload();
  await page.waitForFunction(() => !document.documentElement.classList.contains('gp-diff-start'));
  assert.equal(await bar.count(), 0);
  assert.equal(await rows.last().isVisible(), true);
  await popup.locator('#reset').click();
  await popup.waitForFunction(async () => (await chrome.storage.sync.get('progressiveDiff')).progressiveDiff);
  assert.equal(await popup.locator('#progressiveDiff').isChecked(), true);

  await page.goto(`${url}#diff-b`);
  await page.reload(); // The hash change alone keeps the already displayed diff.
  await waitForPause();
  assert.equal(await page.locator('#diff-b tr').first().isVisible(), true);
  assert.equal(await rows.first().isVisible(), false);
  await bar.getByText('继续').click();
  await bar.waitFor({ state: 'detached' });

  // A deep-linked comment in a later file must be brought into view even
  // though the browser couldn't scroll to its hidden row during navigation.
  const range = `${prUrl}/files/abcdef1..abcdef2`;
  await context.route(range, (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html lang="en"><div id="diff-file-boxes">${file('other', 500)}${
      file('last', 900).replace('<code>line 840', '<code id="issuecomment-9">line 840')
    }</div>`,
  }));
  await page.goto(`${range}#issuecomment-9`);
  await page.waitForFunction(() => document.querySelector('#diff-last tr')?.hasAttribute('data-gp-shown'));
  await bar.waitFor({ state: 'detached' });
  const bounds = await page.locator('#issuecomment-9').boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y < page.viewportSize().height);

  const bigUrl = `${prUrl}/files?style=split`;
  await context.route(bigUrl, (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html lang="en"><div id="diff-file-boxes">${file('big', 3500)}</div>`,
  }));
  await page.goto(bigUrl);
  const all = bar.getByText('Show all gradually');
  await all.waitFor();
  const initial = await meter.evaluate((el) => el.value);
  assert.ok(initial > 0 && initial < 3500);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction((previous) => document.querySelector('progress')?.value > previous, initial);
  await all.waitFor();
  assert.equal(await page.locator('#diff-big tr').last().isVisible(), false);
  await all.click();
  await bar.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#diff-big tr').last().isVisible(), true);

  const smallUrl = `${prUrl}/files?files=readme.md`;
  await context.route(smallUrl, (route) => route.fulfill({
    contentType: 'text/html', body: `<div id="diff-file-boxes">${file('tiny', 20)}</div>`,
  }));
  await page.goto(smallUrl);
  await page.waitForFunction(() => !document.documentElement.classList.contains('gp-diff-start'));
  assert.equal(await page.locator('#diff-tiny tr').last().isVisible(), true);
  assert.equal(await page.locator('.gp-diff-progress, [data-gp-shown], [data-gp-diff]').count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('ok - progressive diff, pause, input, file anchors, native replacements and popup');
}
