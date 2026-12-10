const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Reuse the existing isolated component harness, without running its test suite.
const harness = fs.readFileSync(`${__dirname}/check-download-manager.cjs`, 'utf8').split('\n(async () => {')[0];
const harnessModule = { exports: {} };
vm.runInNewContext(`${harness}\nmodule.exports = { mount, task, rows };`, {
  module: harnessModule, require, __dirname, console,
});
const { mount, task, rows } = harnessModule.exports;
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : node?.children?.map(text).join('') || '';
const descendants = node => [node, ...(node?.children || []).filter(child => child && typeof child === 'object').flatMap(descendants)];

async function main() {
  const deleted = [];
  const ui = mount({
    getDownloadTasks: async () => Array.from({ length: 12 }, (_, index) => task(index + 1, 'completed', 'A', '长剧 A')),
    deleteTasksWithFiles: async (ids, files) => { deleted.push({ ids, files }); return { success: false, error: '测试保留任务' }; },
  });
  await ui.flush();
  assert.equal(rows(ui).length, 1, 'all episodes of the same series must be grouped into one card');
  const deleteBtn = ui.find(node => node.type === 'button' && node.props.title === '删除本剧记录');
  assert.ok(deleteBtn, 'group delete button must be directly visible on the series card');

  deleteBtn.props.onClick(); ui.render();
  assert.equal(deleted.length, 0, 'clicking delete must open confirmation dialog first');
  const dialog = ui.find(node => node.props.role === 'dialog');
  assert.ok(dialog, 'confirmation dialog must be rendered');
  assert.ok(text(dialog).includes('《长剧 A》'));
  const checkbox = descendants(dialog).find(node => node.type === 'input' && node.props.type === 'checkbox');
  assert.equal(checkbox.props.checked, true, 'default must check deleting local files and folder');
  assert.ok(ui.button('删除任务和文件'));

  checkbox.props.onChange({ target: { checked: false } }); ui.render();
  assert.ok(ui.button('移除记录'));

  descendants(ui.find(node => node.props.role === 'dialog'))
    .find(node => node.type === 'button' && text(node) === '取消').props.onClick(); ui.render();
  assert.equal(deleted.length, 0, 'canceling dialog must not delete');

  deleteBtn.props.onClick(); ui.render();
  descendants(ui.find(node => node.props.role === 'dialog'))
    .find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: false } });
  ui.render();
  await ui.button('移除记录').props.onClick(); await ui.flush();
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].ids.length, 12);
  assert.equal(deleted[0].files, false);
  assert.ok(ui.text().includes('测试保留任务'), 'delete failure error must be surfaced to user');
  assert.equal(rows(ui).length, 1, 'failed delete must retain the series group');

  ui.unmount();
  console.log('PASS download group delete: visible on series card, default delete-files checked, toggle, cancel and failure preservation');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
