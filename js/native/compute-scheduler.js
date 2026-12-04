import { runNativeTask } from './worker-tasks.js';
import { requestUiRedraw } from '../rendering/redraw-scheduler.js';

const PREEMPT_GRACE_MS = 280;
const MAX_CHANNEL_CACHE = 48;
const channels = new Map();
let nextJobId = 1;

const hasWorkers = () => typeof Worker === 'function' && typeof window !== 'undefined';

class ComputeChannel {
    constructor(name) {
        this.name = name;
        this.worker = null;
        this.cache = new Map();
        this.lastKey = null;
        this.lastValue = null;
        this.inFlightId = 0;
        this.inFlightKey = null;
        this.inFlightGen = 0;
        this.inFlightOnReady = null;
        this.generation = 0;
        this.consecutiveErrors = 0;
        this.pending = null;
        this.preemptTimer = null;
    }

    #remember(key, value) {
        if (this.cache.has(key)) this.cache.delete(key);
        this.cache.set(key, value);
        while (this.cache.size > MAX_CHANNEL_CACHE) {
            const oldest = this.cache.keys().next().value;
            this.cache.delete(oldest);
        }
        this.lastKey = key;
        this.lastValue = value;
    }

    #clearPreempt() {
        if (this.preemptTimer !== null) {
            clearTimeout(this.preemptTimer);
            this.preemptTimer = null;
        }
    }

    #ensureWorker() {
        if (this.worker) return this.worker;
        const worker = new Worker(new URL('./compute-worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = event => {
            if (this.worker !== worker) return;
            const { id, result, error } = event.data;
            if (id !== this.inFlightId) return;
            const completedKey = this.inFlightKey;
            const completedGen = this.inFlightGen;
            const onReady = this.inFlightOnReady;
            this.inFlightId = 0;
            this.inFlightKey = null;
            this.inFlightOnReady = null;
            this.#clearPreempt();

            if (error) {
                console.error(`[compute:${this.name}]`, error);
            } else if (completedGen === this.generation) {
                this.consecutiveErrors = 0;
                this.#remember(completedKey, result);
                if (typeof onReady === 'function') onReady(result, completedKey);
            }
            if (this.pending) this.#dispatchNext();
        };
        worker.onerror = err => {
            if (this.worker !== worker) return;
            console.error(`[compute:${this.name}] worker error:`, err?.message || err);
            this.consecutiveErrors++;
            this.#terminateWorker();
            if (this.pending && this.consecutiveErrors < 3) this.#dispatchNext();
            else this.pending = null;
        };
        this.worker = worker;
        return worker;
    }

    #terminateWorker() {
        this.#clearPreempt();
        if (this.worker) {
            this.worker.terminate();
            this.worker = null;
        }
        this.inFlightId = 0;
        this.inFlightKey = null;
        this.inFlightOnReady = null;
    }

    #dispatchNext() {
        const job = this.pending;
        if (!job) return;
        this.pending = null;
        if (this.cache.has(job.key)) return;
        const worker = this.#ensureWorker();
        const id = nextJobId++;
        this.inFlightId = id;
        this.inFlightKey = job.key;
        this.inFlightGen = this.generation;
        this.inFlightOnReady = job.onReady;
        worker.postMessage({ id, method: job.method, args: job.args });
    }

    #schedulePreempt() {
        if (this.preemptTimer !== null || !this.inFlightId) return;
        this.preemptTimer = setTimeout(() => {
            this.preemptTimer = null;
            if (this.pending && this.inFlightId && this.pending.key !== this.inFlightKey) {
                this.#terminateWorker();
                this.#dispatchNext();
            }
        }, PREEMPT_GRACE_MS);
    }

    query(key, method, args, onReady = requestUiRedraw) {
        if (this.cache.has(key)) {
            const cached = this.cache.get(key);
            this.#remember(key, cached);
            this.pending = null;
            this.#clearPreempt();
            return { ready: true, value: cached, stale: false, pending: false };
        }
        if (!hasWorkers()) {
            const value = runNativeTask(method, args);
            this.#remember(key, value);
            return { ready: true, value, stale: false, pending: false };
        }
        if (this.inFlightKey === key) {
            this.pending = null;
            this.#clearPreempt();
            this.inFlightOnReady = onReady;
            return { ready: false, value: this.lastValue, stale: true, pending: true };
        }
        this.pending = { key, method, args, onReady };
        if (!this.inFlightId) {
            this.#dispatchNext();
        } else {
            this.#schedulePreempt();
        }
        return { ready: false, value: this.lastValue, stale: true, pending: true };
    }

    cancel() {
        this.pending = null;
        this.#terminateWorker();
    }

    invalidate() {
        this.generation++;
        this.cache.clear();
        this.lastKey = null;
        this.lastValue = null;
    }
}

export function getComputeChannel(name) {
    let channel = channels.get(name);
    if (!channel) {
        channel = new ComputeChannel(name);
        channels.set(name, channel);
    }
    return channel;
}

export function queryComputeChannel(name, key, method, args, options = {}) {
    const onReady = options.onReady === undefined ? requestUiRedraw : options.onReady;
    return getComputeChannel(name).query(key, method, args, onReady);
}

export function cancelComputeChannel(name) {
    channels.get(name)?.cancel();
}

export function invalidateComputeChannel(name) {
    channels.get(name)?.invalidate();
}

export function hasPendingCompute() {
    for (const ch of channels.values()) {
        if (ch.inFlightId !== 0 || ch.pending !== null) return true;
    }
    return false;
}
