// No network, browser, media or real timers. Run: node scripts/check-download-manager.cjs [name].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function mount(api = {}, props = {}) {
  const slots = [], effects = [], cleanups = [], events = new Map(), timers = new Map(), domEvents = new Map();
  let cursor = 0, tree, timerId = 0, writes = 0, dialogOpen;
  const changed = (old, deps) => !old || deps.some((d, i) => !Object.is(d, old[i]));
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { writes++; slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useRef: initial => { const i = cursor++; return slots[i] ||= { current: initial }; },
    useMemo: (fn, deps) => { const i = cursor++; if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { deps, value: fn() }; return slots[i].value; },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => { const i = cursor++; if (changed(slots[i], deps)) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
  };
  const defaults = { getDownloadTasks: async () => [], getSeriesList: async () => [], getMergeTasks: async () => [], getQueueStatus: async () => ({ active: 0, queued: 0, maxConcurrent: 20 }), getSettings: async () => ({ downloaded_play_mode: 'browser' }) };
  const domTarget = scope => ({ addEventListener: (name, fn) => domEvents.set(`${scope}:${name}`, fn), removeEventListener: name => domEvents.delete(`${scope}:${name}`) });
  const moreActions = { open: false, contains: target => target?.insideMenu === true, querySelector: () => ({ focus() { moreActions.focused = true; } }) };
  const window = { ...domTarget('window'), electronAPI: new Proxy({ ...defaults, ...api }, { get: (obj, key) => obj[key] || (key.startsWith('on') ? fn => { events.set(key, fn); return () => events.delete(key); } : async () => ({ success: true })) }) };
  const setTimer = (fn, delay, interval = false) => { const id = ++timerId; timers.set(id, { fn, delay, interval }); return id; };
  const module = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(`${__dirname}/../src/components/DownloadManager.jsx`, 'utf8'), { loader: 'jsx', format: 'cjs' }).code, {
    module, exports: module.exports, require: name => name === '../i18n' ? { t: require('../src/i18n/translator.mjs').formatMessage, useLanguage() {}, getLanguage: () => 'zh-CN' } : name === 'react' ? react : name === './useDialogKeyboard' ? open => { dialogOpen = open; } : {}, window,
    document: { ...domTarget('document'), querySelector: () => null }, console, setTimeout: (fn, delay) => setTimer(fn, delay), clearTimeout: id => timers.delete(id), setInterval: (fn, delay) => setTimer(fn, delay, true), clearInterval: id => timers.delete(id),
  });
  const render = () => { cursor = 0; tree = module.exports.default(props); effects.splice(0).forEach(fn => fn()); };
  const nodes = () => { const out = []; const walk = n => { if (!n || typeof n !== 'object') return; out.push(n); n.children?.forEach(walk); }; walk(tree); return out; };
  const textOf = n => typeof n === 'string' || typeof n === 'number' ? String(n) : n?.children?.map(textOf).join('') || '';
  const find = predicate => nodes().find(predicate);
  render();
  return {
    render, find, nodes, moreActions, dispatch: (scope, name, event = {}) => domEvents.get(`${scope}:${name}`)?.(event), domListeners: () => domEvents.size, text: () => textOf(tree), button: label => find(n => n.type === 'button' && textOf(n).includes(label)),
    flush: async () => { for (let i = 0; i < 25; i++) { await Promise.resolve(); render(); } },
    advance: ms => { for (const [id, timer] of [...timers]) if (timer.delay <= ms && timers.has(id)) { if (!timer.interval) timers.delete(id); timer.fn(); } },
    emit: (name, data) => events.get(name)?.(data), setProps: next => { props = { ...props, ...next }; render(); },
    writes: () => writes, dialogOpen: () => dialogOpen, intervals: () => [...timers.values()].filter(t => t.interval).length,
    unmount: () => cleanups.forEach(fn => fn?.()),
  };
}
const task = (i, status = 'downloading', seriesId = 'A', seriesTitle = '示例剧 A') => ({
  id: `t${seriesId}-${i}`, title: `${seriesTitle} 第${i}集`, status, progress: status === 'completed' ? 100 : 0,
  startTime: i, hongguoInfo: { series_id: seriesId, series_title: seriesTitle, vid_index: i },
});
const rows = ui => ui.nodes().filter(n => (n.props.className || '').includes('dm-group-card'));
const runningMerge = () => ({ id: 'm', seriesId: 'A', status: 'running', total: 2, done: 0, progress: 0, seriesTitle: '示例剧 A', startTime: Date.now() });

(async () => {
  let failures = 0, passed = 0;
  const test = async (name, fn) => { if (process.argv[2] && !new RegExp(process.argv[2]).test(name)) return; try { await fn(); passed++; } catch (error) { failures++; console.error(`FAIL ${name}: ${error.stack}`); } };

  await test('tasks and merges are grouped by series with summary counts', async () => {
    const ui = mount({
      getDownloadTasks: async () => [
        task(1, 'completed', 'A', '长剧 A'),
        task(2, 'downloading', 'A', '长剧 A'),
        task(1, 'completed', 'B', '短剧 B'),
      ],
      getMergeTasks: async () => [
        { id: 'm-b', seriesId: 'B', seriesTitle: '短剧 B', status: 'completed', output: '/tmp/B.mp4', outputName: '短剧 B.mp4', total: 1, startTime: 10 },
      ],
    });
    await ui.flush();
    assert.equal(rows(ui).length, 2, 'two distinct series must render two group cards');
    assert.ok(ui.text().includes('共 2 部剧'));
    assert.ok(ui.text().includes('长剧 A'));
    assert.ok(ui.text().includes('短剧 B'));
    assert.ok(ui.text().includes('短剧 B.mp4'));
    ui.unmount();
  });

  await test('initial fast snapshot and one deferred file verification stop while hidden', async () => {
    const calls = [];
    let finishVerify;
    const ui = mount({
      getDownloadTasks: async options => {
        const verify = options?.verifyFiles === true;
        calls.push(verify);
        if (verify) return new Promise(resolve => { finishVerify = () => resolve([task(1)]); });
        return [task(1)];
      },
    });
    await ui.flush();
    assert.deepEqual(calls, [false], 'the list must render before disk verification');
    ui.advance(1000); await ui.flush();
    assert.deepEqual(calls, [false, true], 'file verification must run once after the fast snapshot');
    ui.advance(15000); await ui.flush();
    assert.deepEqual(calls, [false, true], 'periodic polling must not supersede an in-flight verification');
    finishVerify(); await ui.flush();
    ui.find(n => n.type === 'button' && n.props.title === '删除本剧记录').props.onClick(); ui.render();
    assert.equal(ui.dialogOpen(), true);
    ui.setProps({ active: false });
    const before = calls.length;
    ui.advance(20000); await ui.flush();
    assert.equal(ui.intervals(), 0);
    assert.equal(calls.length, before);
    assert.equal(ui.dialogOpen(), false);
    const writes = ui.writes();
    ui.emit('onDownloadProgress', { id: 'tA-1', progress: 98 });
    ui.advance(250); await ui.flush();
    assert.equal(ui.writes(), writes, 'hidden page must ignore high frequency task events');
    ui.unmount();
  });

  await test('progress events coalesce into one task update and keep the latest value', async () => {
    const ui = mount({ getDownloadTasks: async () => [task(1)] });
    await ui.flush();
    const before = ui.writes();
    for (let progress = 1; progress <= 80; progress++) ui.emit('onDownloadProgress', { id: 'tA-1', progress });
    assert.equal(ui.writes(), before, 'progress must wait for one short batch');
    ui.advance(250); await ui.flush();
    assert.equal(ui.writes() - before, 1);
    assert.ok(ui.text().includes('80%'));
    ui.unmount();
  });

  await test('expanding a group shows per-episode rows and supports retry', async () => {
    let retried;
    const ui = mount({
      getDownloadTasks: async () => [task(1, 'completed'), task(2, 'failed')],
      retryTasks: async ids => { retried = ids; return { success: true, count: ids.length }; },
    });
    await ui.flush();
    assert.ok(!ui.text().includes('示例剧 A 第2集'), 'episodes start collapsed');
    ui.find(n => n.type === 'button' && n.props.title === '展开分集明细').props.onClick(); ui.render();
    assert.ok(ui.text().includes('示例剧 A 第2集'));
    await ui.button('重试').props.onClick(); await ui.flush();
    assert.deepEqual(retried, ['tA-2']);
    ui.unmount();
  });

  await test('manual merge, cancel merge and unknown eta formatting', async () => {
    let mergedArgs, cancelledId;
    const ui = mount({
      getDownloadTasks: async () => [task(1, 'completed'), task(2, 'completed')],
      mergeSeries: async (...args) => { mergedArgs = args; return { success: true }; },
      cancelMerge: async id => { cancelledId = id; return { success: false, error: '无法取消' }; },
    });
    await ui.flush();
    await ui.button('合并为单文件').props.onClick(); await ui.flush();
    assert.equal(mergedArgs[0], 'A');
    ui.unmount();

    const uiMerging = mount({
      getDownloadTasks: async () => [task(1, 'completed'), task(2, 'completed')],
      getMergeTasks: async () => [{ ...runningMerge(), etaSeconds: null }],
      cancelMerge: async id => { cancelledId = id; return { success: false, error: '无法取消' }; },
    });
    await uiMerging.flush();
    assert.ok(!uiMerging.text().includes('0 分'), 'unknown eta must not claim zero minutes');
    await uiMerging.button('取消合并').props.onClick(); await uiMerging.flush();
    assert.equal(cancelledId, 'm');
    assert.ok(uiMerging.text().includes('无法取消'));
    uiMerging.unmount();
  });

  await test('playback defaults to system player and switches to library built-in player via playSeries', async () => {
    const browserCalls = [], seriesCalls = [];
    const merged = { id: 'm-1', seriesId: 'A', seriesTitle: '示例剧 A', status: 'completed', output: '/tmp/A.mp4', outputName: 'A.mp4', total: 2, startTime: 10 };
    const ui = mount({
      getSettings: async () => ({ downloaded_play_mode: 'browser' }),
      getMergeTasks: async () => [merged],
      playDownloadedInBrowser: async payload => { browserCalls.push(payload); return { success: true }; },
      playSeries: async payload => { seriesCalls.push(payload); return { success: true }; },
    });
    await ui.flush();
    await ui.button('播放').props.onClick(); await ui.flush();
    assert.equal(browserCalls.length, 1);
    assert.equal(browserCalls[0].filePath, '/tmp/A.mp4');
    await ui.button('内置播放').props.onClick(); await ui.flush();
    assert.equal(seriesCalls.length, 1);
    assert.equal(seriesCalls[0].seriesId, 'A');
    assert.equal(seriesCalls[0].resume, true);
    ui.unmount();
  });

  await test('builtin play mode preference opens library player for primary Play button', async () => {
    const seriesCalls = [];
    const merged = { id: 'm-1', seriesId: 'A', seriesTitle: '示例剧 A', status: 'completed', output: '/tmp/A.mp4', outputName: 'A.mp4', total: 2, startTime: 10 };
    const ui = mount({
      getSettings: async () => ({ downloaded_play_mode: 'builtin' }),
      getMergeTasks: async () => [merged],
      playSeries: async payload => { seriesCalls.push(payload); return { success: true }; },
    });
    await ui.flush();
    await ui.button('播放').props.onClick(); await ui.flush();
    assert.equal(seriesCalls.length, 1);
    assert.equal(seriesCalls[0].seriesId, 'A');
    assert.equal(seriesCalls[0].resume, true);
    assert.ok(ui.button('系统播放'), 'secondary button must offer system player playback');
    ui.unmount();
  });

  await test('pausing switches button to resume instead of retry, and live progress survives queue-changed events', async () => {
    const retried = [];
    const stopped = [];
    const ui = mount({
      getDownloadTasks: async () => [task(1, 'downloading', 'A', '示例剧 A'), task(2, 'pending', 'A', '示例剧 A')],
      stopTasks: async ids => { stopped.push(...ids); return { success: true, count: ids.length }; },
      retryTasks: async ids => { retried.push(...ids); return { success: true, count: ids.length }; },
    });
    await ui.flush();
    const pauseBtn = ui.find(n => n.type === 'button' && n.props.title === '暂停本剧下载');
    assert.ok(pauseBtn, 'active group should show Pause button');
    ui.emit('onDownloadProgress', { id: 'tA-1', progress: 60, receivedBytes: 600, totalBytes: 1000 });
    ui.emit('onDownloadQueueChanged', {});
    ui.advance(250); await ui.flush();
    assert.ok(ui.text().includes('30%'), 'live progress must not be dropped by concurrent queue-changed refresh');

    await pauseBtn.props.onClick(); await ui.flush();
    assert.deepEqual(stopped, ['tA-1', 'tA-2']);
    assert.ok(ui.button('继续'), 'paused group must show Resume (继续) button');
    assert.ok(!ui.button('重试'), 'paused group must not show Retry (重试) button');

    await ui.button('继续').props.onClick(); await ui.flush();
    assert.deepEqual(retried, ['tA-1', 'tA-2']);
    assert.ok(ui.find(n => n.type === 'button' && n.props.title === '暂停本剧下载'), 'resuming must optimistically restore Pause button');
    ui.unmount();
  });

  await test('completed merge retains series cover after source episode tasks are deleted', async () => {
    const merged = {
      id: 'm-cover', seriesId: 'C', seriesTitle: '封面剧 C', cover: 'https://example.invalid/cover-c.jpg',
      status: 'completed', output: '/tmp/C.mp4', outputName: '封面剧 C.mp4', total: 80, startTime: 20,
    };
    const ui = mount({
      getDownloadTasks: async () => [],
      getMergeTasks: async () => [merged],
    });
    await ui.flush();
    assert.ok(ui.find(n => n.type === 'img' && n.props.src === 'https://example.invalid/cover-c.jpg'), 'merged series card must display cover image');
    ui.unmount();
  });

  await test('concurrency picker updates maxConcurrent live via setMaxConcurrent', async () => {
    const calls = [];
    const ui = mount({
      getQueueStatus: async () => ({ active: 5, queued: 10, maxConcurrent: 10 }),
      setMaxConcurrent: async n => { calls.push(n); return { success: true, maxConcurrent: n, active: 5, queued: 10 }; },
    });
    await ui.flush();
    const select = ui.find(n => n.type === 'select' && (n.props.className || '').includes('dm-concurrency-select'));
    assert.ok(select, 'concurrency select must be rendered in DownloadManager toolbar');
    assert.equal(select.props.value, 10);
    await select.props.onChange({ target: { value: '15' } });
    await ui.flush();
    assert.deepEqual(calls, [15]);
    assert.equal(ui.find(n => n.type === 'select' && (n.props.className || '').includes('dm-concurrency-select')).props.value, 15);
    ui.unmount();
  });

  await test('active download displays elapsed time and estimated remaining time', async () => {
    const ui = mount({
      getDownloadTasks: async () => [task(1, 'downloading', 'A', '示例剧 A'), task(2, 'pending', 'A', '示例剧 A')],
    });
    await ui.flush();
    assert.ok(ui.text().includes('已耗时'), 'active download must display elapsed time');
    assert.ok(ui.text().includes('预计剩余'), 'active download must display ETA');
    ui.unmount();
  });

  await test('deleting a merged group defaults to deleting files and folder, skipping missing file errors', async () => {
    const mergeDeletes = [], folderDeletes = [];
    const merged = {
      id: 'm-del', seriesId: 'D', seriesTitle: '待删剧 D', status: 'completed',
      output: '/tmp/downloads/待删剧 D/待删剧 D_合集.mp4', outputName: '待删剧 D_合集.mp4', outputBytes: 2048, total: 10, startTime: 30,
    };
    const ui = mount({
      getDownloadTasks: async () => [],
      getMergeTasks: async () => [merged],
      deleteMergeTask: async (id, opts) => { mergeDeletes.push({ id, deleteFiles: opts?.deleteFiles }); return { success: true }; },
      deleteSeriesDownloadFolder: async payload => { folderDeletes.push(payload); return { success: true }; },
    });
    await ui.flush();
    ui.find(n => n.type === 'button' && n.props.title === '删除本剧记录').props.onClick();
    ui.render();
    await ui.button('删除任务和文件').props.onClick();
    await ui.flush();
    assert.equal(mergeDeletes.length, 1);
    assert.equal(mergeDeletes[0].id, 'm-del');
    assert.equal(mergeDeletes[0].deleteFiles, true);
    assert.equal(folderDeletes.length, 1);
    assert.equal(folderDeletes[0].seriesId, 'D');
    assert.equal(folderDeletes[0].paths[0], '/tmp/downloads/待删剧 D');
    ui.unmount();
  });

  console.log(`${passed}/${passed + failures} download manager checks passed`);
  process.exitCode = failures ? 1 : 0;
})();
