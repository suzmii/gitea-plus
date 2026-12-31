// Gitea 1.26 renders PR diffs as ordinary HTML, including the responses to
// “Load diff” and “Show more files”. Delay layout while Gitea initializes its UI.
(() => {
  'use strict';

  if (!/\/pulls\/\d+\/files(?:\/[a-f0-9]{7,64}\.\.[a-f0-9]{7,64})?\/?$/.test(location.pathname)) return;

  const TABLE = '.code-diff > table.chroma[data-path]';
  const THRESHOLD = 400;
  const LAZY_THRESHOLD = 3000;
  const PAGE_ROWS = 1024;
  const MAX_ROWS = 64;
  const BUDGET_MS = 4;
  const root = document.documentElement;
  root.classList.add('gp-diff-start');

  let boxes;
  let enabled = true;
  let frame = 0;
  let lastFrame = 0;
  let limit = MAX_ROWS;
  let total = 0;
  let done = 0;
  let progress;
  let paused = false;
  let anchor;
  let followScroll = true;
  let checkpoint;
  let nextCheck = PAGE_ROWS;
  const queue = [];

  function makeProgress() {
    const zh = root.lang.toLowerCase().startsWith('zh');
    const bar = document.createElement('div');
    bar.className = 'gp-diff-progress';
    const meter = document.createElement('progress');
    const label = document.createElement('span');
    const title = zh ? '已显示差异行数' : 'Diff rows shown';
    meter.setAttribute('aria-label', title);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ui basic tiny button';
    const pause = zh ? '暂停' : 'Pause';
    const resume = zh ? '继续' : 'Resume';
    const showAll = zh ? '分批显示全部' : 'Show all gradually';
    button.textContent = pause;
    button.addEventListener('click', () => {
      if (checkpoint) {
        followScroll = false;
        checkpoint = null;
      } else {
        paused = !paused;
      }
      button.textContent = paused ? resume : pause;
      schedule();
    });
    bar.append(meter, label, button);
    // Keep pause reachable when loading more files far down the page.
    const stats = document.querySelector('.diff-detail-box .diff-detail-stats');
    if (stats) stats.after(bar);
    else boxes.prepend(bar);
    return {
      bar,
      waiting(value) {
        const text = value ? showAll : pause;
        if (button.textContent !== text) button.textContent = text;
      },
      update() {
        meter.max = total;
        meter.value = done;
        label.textContent = zh ? `${done} / ${total} 行` : `${done} / ${total} rows`;
      },
    };
  }

  function finish() {
    cancelAnimationFrame(frame);
    for (const job of queue) job.table.removeAttribute('data-gp-diff');
    queue.length = 0;
    progress?.bar.remove();
    progress = anchor = checkpoint = null;
    paused = false;
    followScroll = true;
    nextCheck = PAGE_ROWS;
    frame = lastFrame = total = done = 0;
    limit = MAX_ROWS;
  }

  function schedule() {
    if (!frame && !paused && queue.length) frame = requestAnimationFrame(reveal);
  }

  function prioritizeTarget() {
    if (!queue.length) return;
    const target = document.getElementById(location.hash.slice(1));
    const box = target?.closest('.diff-file-box');
    anchor = null;
    if (!box) return;
    const index = queue.findIndex(({ table }) => box.contains(table));
    if (index < 0) return;
    if (index > 0) queue.unshift(...queue.splice(index, 1));
    anchor = target.closest('tr:not([data-gp-shown])');
    checkpoint = null;
    nextCheck = done + PAGE_ROWS;
    if (!paused) progress.waiting(false);
    schedule();
  }

  function reveal(timestamp) {
    frame = 0;
    if (paused) return;
    // A large visible tree can itself cause long accessibility updates. Stop
    // reading ahead when the last revealed row is several screens below us.
    // Read geometry before this frame's writes, only at page boundaries.
    if (checkpoint) {
      if (checkpoint.getBoundingClientRect().top > window.innerHeight * 3) {
        progress.waiting(true);
        return;
      }
      checkpoint = null;
      progress.waiting(false);
    }
    // Layout, paint and the accessibility update happen after this callback.
    // Use both a JS deadline and a row cap, backing off after a slow frame.
    if (lastFrame && timestamp - lastFrame > 25) limit = Math.max(8, limit >> 1);
    else limit = Math.min(MAX_ROWS, limit + 4);
    lastFrame = timestamp;
    const deadline = performance.now() + BUDGET_MS;
    let remaining = limit;
    let scrollTo;
    while (queue.length && remaining > 0 && performance.now() < deadline) {
      const job = queue[0];
      const { table, row } = job;
      if (!table.isConnected || !row || row.parentElement !== job.body) {
        table.removeAttribute('data-gp-diff');
        queue.shift();
        total -= job.left;
        continue;
      }
      if (table.dataset.gpDiff === 'waiting') table.dataset.gpDiff = 'running';
      job.row = row.nextElementSibling;
      row.setAttribute('data-gp-shown', '');
      if (row === anchor) {
        scrollTo = row;
        anchor = null;
      }
      remaining--;
      if (job.left) {
        done++;
        job.left--;
      }
      if (followScroll && !anchor && total >= LAZY_THRESHOLD && done >= nextCheck && done < total) {
        checkpoint = row;
        nextCheck = done + PAGE_ROWS;
        break;
      }
    }
    if (scrollTo) scrollTo.scrollIntoView({ block: 'center' });
    if (!queue.length) {
      finish();
      return;
    }
    progress.update();
    schedule();
  }

  function enqueue(tables) {
    if (!enabled) return;
    const jobs = [];
    let count = 0;
    for (const table of tables) {
      const body = table.tBodies[0];
      if (!body?.firstElementChild || table.tBodies.length !== 1 || table.dataset.gpDiff) continue;
      const left = body.childElementCount;
      jobs.push({ table, body, row: body.firstElementChild, left });
      count += left;
    }
    if (count < THRESHOLD) return;
    for (const job of jobs) {
      job.table.dataset.gpDiff = 'waiting';
      queue.push(job);
    }
    total += count;
    progress ??= makeProgress();
    progress.update();
    prioritizeTarget();
    schedule();
  }

  // Gitea replaces the placeholder with a table or a batch of file boxes.
  // Inline review forms and context expansions can land behind the cursor.
  const observer = new MutationObserver((records) => {
    const tables = new Set();
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.tagName === 'TR' && node.parentElement?.parentElement?.dataset.gpDiff === 'running') {
          node.setAttribute('data-gp-shown', '');
          continue;
        }
        if (node.matches(TABLE)) tables.add(node);
        if (node.matches('.diff-file-box, .diff-file-body, .code-diff')) {
          for (const table of node.querySelectorAll(TABLE)) tables.add(table);
        }
      }
    }
    if (tables.size) enqueue(tables);
  });

  function setEnabled(value) {
    enabled = value !== false;
    if (!enabled) {
      root.classList.remove('gp-diff-start');
      observer.disconnect();
      finish();
    } else if (boxes) {
      observer.observe(boxes, { childList: true, subtree: true });
    }
  }

  async function start() {
    try {
      const stored = await chrome.storage.sync.get('progressiveDiff');
      setEnabled(stored.progressiveDiff);
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'sync' && changes.progressiveDiff) setEnabled(changes.progressiveDiff.newValue);
      });
      if (document.readyState === 'loading') {
        await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
      }
      boxes = document.getElementById('diff-file-boxes');
      if (!boxes) return;
      setEnabled(enabled);
      if (enabled) enqueue(boxes.querySelectorAll(TABLE));
      window.addEventListener('hashchange', prioritizeTarget);
      const wake = () => { if (checkpoint) schedule(); };
      window.addEventListener('scroll', wake, { passive: true });
      window.addEventListener('resize', wake);
      boxes.addEventListener('click', wake);
    } catch (error) {
      setEnabled(false);
      console.warn('Gitea Plus: could not start progressive diff', error);
    } finally {
      root.classList.remove('gp-diff-start');
    }
  }

  start();
})();
