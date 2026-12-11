
import { wholeVolumeSummary } from '../bench/measure.mjs';
import { readableBytes } from '../bench/measure.mjs';
import { element, setText } from './dom.mjs';

function batchRow(batch) {
  const pages = batch.pages.length ? batch.pages.join('、') : '暂无页取用';
  return element('tr', { dataset: { delivery: batch.deliveryId, state: batch.state } }, [
    element('td', { text: batch.deliveryId }),
    element('td', { text: String(batch.status ?? '—') }),
    element('td', { text: readableBytes(batch.volumeBytes) }),
    element('td', { text: batch.pageCount + ' 页 · ' + readableBytes(batch.usefulBytes) }),
    element('td', { text: readableBytes(batch.unusedBytes) }),
    element('td', { text: pages }),
  ]);
}

// 仅整卷兼容线专用：把请求明细按整卷批次归并，
// 复核员可直接读到整卷份数、各页取用字节与剩余未用字节。
export class WholeVolumePane {
  constructor(root) {
    this.root = root;
    this.key = '';
    this.detail = element('details', { className: 'whole-pane' });
    this.summary = element('summary', { text: '整卷共用复核' });
    this.overview = element('p', { className: 'small' });
    this.table = element('table', { 'aria-label': '整卷批次明细' }, [
      element('thead', {}, [
        element('tr', {}, [
          element('th', { text: '整卷批次' }),
          element('th', { text: '状态' }),
          element('th', { text: '实到整卷字节' }),
          element('th', { text: '页取用' }),
          element('th', { text: '未取用字节' }),
          element('th', { text: '取用页' }),
        ]),
      ]),
      element('tbody'),
    ]);
    this.body = this.table.querySelector('tbody');
    this.detail.append(this.summary, this.overview, this.table);
    root.append(this.detail);
  }

  sync(desk) {
    if (!desk.trace || !desk.volume || desk.volume.line !== 'whole') {
      this.detail.hidden = true;
      this.key = '';
      return;
    }
    this.detail.hidden = false;
    const summary = wholeVolumeSummary(desk.trace.snapshot(), desk.volume.directory);
    const key = JSON.stringify(summary);
    if (key === this.key) return;
    this.key = key;
    setText(
      this.summary,
      '整卷共用复核（实际收到 ' + summary.copies + ' 份整卷）',
    );
    setText(
      this.overview,
      '整卷每份 ' + readableBytes(summary.volumeSize)
        + ' · 实到合计 ' + readableBytes(summary.deliveredBytes)
        + ' · 页取用合计 ' + readableBytes(summary.usefulBytes)
        + ' · 仍未取用 ' + readableBytes(summary.unusedBytes),
    );
    this.body.replaceChildren(...summary.batches.map(batchRow));
  }
}
