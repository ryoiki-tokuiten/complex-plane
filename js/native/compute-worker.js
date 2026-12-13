function collectTransferables(value, out, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 4) return;
    if (ArrayBuffer.isView(value)) {
        if (value.buffer && value.buffer.byteLength > 0) out.add(value.buffer);
        return;
    }
    if (value instanceof ArrayBuffer) {
        if (value.byteLength > 0) out.add(value);
        return;
    }
    if (Array.isArray(value)) {
        if (value.length > 0 && typeof value[0] !== 'object') return;
        for (let i = 0; i < value.length; i++) collectTransferables(value[i], out, depth + 1);
        return;
    }
    for (const key in value) {
        const v = value[key];
        if (v && typeof v === 'object') collectTransferables(v, out, depth + 1);
    }
}

const pendingQueue = [];
let runTask = null;
let initError = null;

function dispatch(data) {
    const { id, method, args } = data;
    if (initError) {
        self.postMessage({ id, error: initError });
        return;
    }
    try {
        const result = runTask(method, args);
        const transfers = new Set();
        collectTransferables(result, transfers);
        self.postMessage({ id, result }, [...transfers]);
    } catch (error) {
        self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
}

self.onmessage = event => {
    if (runTask || initError) dispatch(event.data);
    else pendingQueue.push(event.data);
};

import('./worker-tasks.js')
    .then(({ runNativeTask }) => {
        runTask = runNativeTask;
        while (pendingQueue.length) dispatch(pendingQueue.shift());
    })
    .catch(error => {
        initError = error instanceof Error ? error.message : String(error);
        while (pendingQueue.length) dispatch(pendingQueue.shift());
    });
