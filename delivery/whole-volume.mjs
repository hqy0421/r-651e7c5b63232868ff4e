
import { DeliveryError } from './http-reader.mjs';

// 仅整卷兼容线不支持分段请求：同一版卷在同一轮记录里只拉一次整卷，
// 之后所有图页（包括后续跳读到的页）都从这份已到浏览器的字节中切取。
export class WholeVolumeCache {
  constructor({ address, directory, trace }) {
    this.address = address;
    this.directory = directory;
    this.trace = trace;
    this.scope = null;
    this.sequence = 0;
    this.pending = null;
    this.stored = null;
  }

  nextDeliveryId() {
    this.sequence += 1;
    return 'whole-' + this.sequence;
  }

  // 已完整驻留的整卷；后续跳读直接切字节，不再产生请求。
  isResident() {
    return this.stored !== null;
  }

  beginDelivery() {
    if (this.stored) {
      return { id: this.stored.id, promise: Promise.resolve(this.stored), row: this.stored.row };
    }
    if (!this.pending) {
      const deliveryId = this.nextDeliveryId();
      const row = this.trace.begin({
        owner: '整卷共用',
        item: this.directory.id,
        source: '整卷 HTTP',
        deliveryId,
        role: 'delivery',
      });
      const promise = this.fetchWhole(deliveryId, row);
      this.pending = { id: deliveryId, promise, row };
    }
    return this.pending;
  }

  async fetchWhole(deliveryId, row) {
    try {
      const response = await fetch(this.address, {
        cache: 'no-store',
        signal: this.scope?.signal,
      });
      const responseRange = response.headers.get('Content-Range');
      this.trace.headers(row, response.status, responseRange);
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new DeliveryError('整卷兼容线未返回整卷（HTTP ' + response.status + '）');
      }
      if (responseRange) {
        await response.body?.cancel();
        throw new DeliveryError('整卷兼容线不应返回分段响应');
      }
      const chunks = [];
      let length = 0;
      const reader = response.body?.getReader();
      if (!reader) {
        throw new DeliveryError('交付正文为空');
      }
      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) break;
          length += result.value.byteLength;
          if (length > this.directory.size) {
            await reader.cancel();
            throw new DeliveryError('收到超出卷长的正文');
          }
          this.trace.chunk(row, result.value.byteLength);
          chunks.push(result.value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (length !== this.directory.size) {
        throw new DeliveryError('服务端正文提前结束');
      }
      const stored = { id: deliveryId, bytes: merged, row };
      this.trace.complete(row, 0);
      this.stored = stored;
      return stored;
    } catch (error) {
      const wrapped = error?.name === 'AbortError'
        ? error
        : error instanceof TypeError
          ? new DeliveryError('交付连接提前关闭', { cause: error })
          : error;
      this.trace.fail(row, wrapped);
      throw wrapped;
    } finally {
      this.pending = null;
    }
  }

  // 每张图页产生一条取用记录，并等待同一份整卷；整卷只实际传输一次。
  async read(entry, owner) {
    const delivery = this.beginDelivery();
    const row = this.trace.begin({
      owner,
      item: entry.id,
      source: '整卷缓存',
      range: entry.range,
      deliveryId: delivery.id,
      role: 'page',
    });
    try {
      const result = await delivery.promise;
      const bytes = result.bytes.slice(entry.start, entry.end + 1);
      this.directory.verify(entry, bytes);
      this.trace.headers(row, 200, null);
      this.trace.complete(row, bytes.length);
      return bytes;
    } catch (error) {
      this.trace.fail(row, error);
      throw error;
    }
  }
}
