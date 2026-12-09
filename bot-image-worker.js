const { parentPort, workerData } = require('node:worker_threads');
const { renderPng } = require('./bot-images');

try {
  const png = renderPng(workerData.svg, workerData.options);
  // Buffer 可能共享 Node 的 slab，不能直接转移其底层内存。
  // 使用独占 Uint8Array，在 worker 内复制一次后将所有权转移给主线程。
  const bytes = new Uint8Array(png.byteLength);
  bytes.set(png);
  parentPort.postMessage({ type: 'png', bytes }, [bytes.buffer]);
} catch (error) {
  parentPort.postMessage({
    type: 'error', name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : '长图渲染失败',
  });
}
