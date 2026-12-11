
export const stateLabels = Object.freeze({
  cold: '未读',
  reading: '读取中',
  ready: '可读',
  error: '未交付',
  aborted: '已取消',
  complete: '读完',
});

export function availableSpans(directory, store) {
  const spans = [];
  for (const entry of directory.pages) {
    if (store.state(entry.id).state !== 'ready') {
      continue;
    }
    const previous = spans.at(-1);
    if (previous && entry.ordinal === previous.end + 1) {
      previous.end = entry.ordinal;
      previous.last = entry.label;
    } else {
      spans.push({ start: entry.ordinal, end: entry.ordinal, first: entry.label, last: entry.label });
    }
  }
  return spans;
}

export function progressFor(entries, store) {
  const counts = { cold: 0, reading: 0, ready: 0, error: 0 };
  for (const entry of entries) {
    counts[store.state(entry.id).state] += 1;
  }
  return counts;
}

export function reportRows(trace, filter) {
  return trace.snapshot().filter((row) => {
    switch (filter) {
      case 'pages':
        return row.role === 'page';
      case 'deliveries':
        return row.role === 'delivery';
      case 'incomplete':
        return row.state !== 'complete';
      default:
        return true;
    }
  });
}

export function totalsFor(rows) {
  const totals = {
    requests: 0,
    copies: 0,
    active: 0,
    complete: 0,
    failed: 0,
    aborted: 0,
    scriptBytes: 0,
    elapsed: 0,
  };
  for (const row of rows) {
    if (row.role === 'delivery' || row.source.endsWith('HTTP')) {
      totals.requests += 1;
    } else {
      totals.copies += 1;
    }
    if (row.state === 'reading') totals.active += 1;
    if (row.state === 'complete') totals.complete += 1;
    if (row.state === 'error') totals.failed += 1;
    if (row.state === 'aborted') totals.aborted += 1;
    totals.scriptBytes += row.bytes;
    totals.elapsed = Math.max(totals.elapsed, row.relativeStartMs + row.elapsedMs);
  }
  return totals;
}

// 整卷兼容线复核：按整卷批次归并，给出实际收到的整卷份数、
// 各批次被图页取用的字节以及仍未取用的字节量。
export function wholeVolumeSummary(rows, directory) {
  const deliveries = new Map();
  for (const row of rows) {
    if (row.role !== 'delivery' || !row.deliveryId) continue;
    deliveries.set(row.deliveryId, {
      deliveryId: row.deliveryId,
      status: row.status,
      state: row.state,
      volumeBytes: row.bytes,
      usefulBytes: 0,
      pageCount: 0,
      pages: [],
    });
  }
  for (const row of rows) {
    if (row.role !== 'page' || !row.deliveryId) continue;
    const batch = deliveries.get(row.deliveryId);
    if (!batch) continue;
    batch.usefulBytes += row.state === 'complete' ? row.useful : 0;
    if (row.state === 'complete') {
      batch.pageCount += 1;
      batch.pages.push(row.item);
    }
  }
  const batches = [...deliveries.values()].map((batch) => ({
    ...batch,
    unusedBytes: Math.max(0, batch.volumeBytes - batch.usefulBytes),
  }));
  return {
    batches,
    copies: batches.length,
    volumeSize: directory?.size ?? 0,
    deliveredBytes: batches.reduce((sum, batch) => sum + batch.volumeBytes, 0),
    usefulBytes: batches.reduce((sum, batch) => sum + batch.usefulBytes, 0),
    unusedBytes: batches.reduce((sum, batch) => sum + batch.unusedBytes, 0),
  };
}

export function readableBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MiB';
}

export function spanText(spans) {
  if (spans.length === 0) {
    return '暂无可读页';
  }
  return spans.map((span) => span.start === span.end
    ? span.first
    : span.first + '–' + span.last).join('、');
}
