import { runNativeTask } from './worker-tasks.js';
import { requestUiRedraw } from '../rendering/redraw-scheduler.js';
import { LIMITS } from '../constants/numerical.js';
import bendEngine from '../rendering/bend_engine.mjs';

const { preemptGraceMs: PREEMPT_GRACE_MS, maxChannelCache: MAX_CHANNEL_CACHE } = LIMITS.scheduler;
const channels = new Map();
const activityListeners = new Set();
let nextJobId = 1;

const hasWorkers = () => typeof Worker === 'function' && typeof window !== 'undefined';

function notifyActivity() {
    for (const fn of activityListeners) fn();
}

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
        this.bendState = bendEngine.worker_ch_start();
        this.generation = Number(this.bendState.gen);
        this.consecutiveErrors = 0;
        this.pending = null;
        this.preemptTimer = null;
        this.busy = false;
        this.workerReady = false;
    }

    #stepBend(ev) {
        this.bendState = bendEngine.worker_ch_step(this.bendState, ev);
        this.generation = Number(this.bendState.gen);
        return this.bendState;
    }

    #syncBusy() {
        const next = this.inFlightId !== 0 || this.pending !== null;
        if (next === this.busy) return;
        this.busy = next;
        notifyActivity();
    }

    #remember(key, value) {
        if (this.cache.has(key)) this.cache.delete(key);
        this.cache.set(key, value);
        while (this.cache.size > MAX_CHANNEL_CACHE) {
            this.cache.delete(this.cache.keys().next().value);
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
            this.workerReady = true;
            const { id, result, error } = event.data;
            if (id !== this.inFlightId) return;
            const completedKey = this.inFlightKey;
            const completedGen = this.inFlightGen;
            const onReady = this.inFlightOnReady;
            const accepted = Boolean(bendEngine.worker_ch_accepts_completion(this.bendState, completedGen));
            this.#stepBend(bendEngine.w_ev_complete(completedGen));
            this.inFlightId = 0;
            this.inFlightKey = null;
            this.inFlightOnReady = null;
            this.#clearPreempt();

            if (error) {
                console.error(`[compute:${this.name}]`, error);
            } else if (accepted) {
                this.consecutiveErrors = 0;
                this.#remember(completedKey, result);
                if (typeof onReady === 'function') onReady(result, completedKey);
            }
            if (this.pending) this.#dispatchNext();
            this.#syncBusy();
        };
        worker.onerror = err => {
            if (this.worker !== worker) return;
            console.error(`[compute:${this.name}] worker error:`, err?.message || err);
            this.consecutiveErrors++;
            this.#terminateWorker();
            this.#stepBend(bendEngine.w_ev_preempt());
            if (this.pending && this.consecutiveErrors < 3) this.#dispatchNext();
            else this.pending = null;
            this.#syncBusy();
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
        this.workerReady = false;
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
        this.inFlightGen = job.gen;
        this.inFlightOnReady = job.onReady;
        worker.postMessage({ id, method: job.method, args: job.args });
    }

    #schedulePreempt() {
        if (this.preemptTimer !== null || !this.inFlightId || !this.workerReady) return;
        this.preemptTimer = setTimeout(() => {
            this.preemptTimer = null;
            if (this.pending && this.inFlightId && this.pending.key !== this.inFlightKey) {
                this.#terminateWorker();
                this.#stepBend(bendEngine.w_ev_preempt());
                this.#dispatchNext();
                this.#syncBusy();
            }
        }, PREEMPT_GRACE_MS);
    }

    query(key, method, args, onReady = requestUiRedraw) {
        if (this.cache.has(key)) {
            this.#stepBend(bendEngine.w_ev_cache_hit());
            const cached = this.cache.get(key);
            this.#remember(key, cached);
            this.pending = null;
            this.#clearPreempt();
            this.#syncBusy();
            return { ready: true, value: cached, stale: false, pending: false };
        }
        if (!hasWorkers()) {
            this.#stepBend(bendEngine.w_ev_cache_hit());
            const value = runNativeTask(method, args);
            this.#remember(key, value);
            return { ready: true, value, stale: false, pending: false };
        }
        if (this.inFlightKey === key && this.inFlightGen === this.generation) {
            this.pending = null;
            this.#clearPreempt();
            this.inFlightOnReady = onReady;
            this.#syncBusy();
            return { ready: false, value: this.lastValue, stale: true, pending: true };
        }
        this.#stepBend(bendEngine.w_ev_query_new());
        const gen = this.generation;
        this.pending = { key, method, args, onReady, gen };
        if (!this.inFlightId) this.#dispatchNext();
        else this.#schedulePreempt();
        this.#syncBusy();
        return { ready: false, value: this.lastValue, stale: true, pending: true };
    }

    cancel() {
        this.#stepBend(bendEngine.w_ev_cancel());
        this.pending = null;
        this.#terminateWorker();
        this.#syncBusy();
    }
}

function getComputeChannel(name) {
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

export function hasPendingCompute() {
    for (const ch of channels.values()) if (ch.busy) return true;
    return false;
}

export function isComputeGroupBusy(channelNames) {
    for (let i = 0; i < channelNames.length; i++) {
        if (channels.get(channelNames[i])?.busy) return true;
    }
    return false;
}

export function subscribeComputeActivity(listener) {
    activityListeners.add(listener);
    return () => activityListeners.delete(listener);
}
