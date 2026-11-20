import { state } from '../store/state.js';
import { runtime } from '../store/runtime.js';
import { requestDomainRedraw, requestRedrawAll } from '../rendering/redraw-scheduler.js';
import { signal } from '@preact/signals';

const RASTER_MEDIA_TIME_EPSILON = 1e-4;

export const isMediaInputShape = (shape = state.currentInputShape) => shape === 'media';
export const getMediaSource = () => runtime.media.video || runtime.media.image;

function getRasterSourceDimensions(source) {
    if (!source) return { width: 0, height: 0, aspectRatio: 1 };
    const width = Math.max(0, source.videoWidth || source.naturalWidth || source.width || 0);
    const height = Math.max(0, source.videoHeight || source.naturalHeight || source.height || 0);
    return width && height ? { width, height, aspectRatio: width / height } : { width: 0, height: 0, aspectRatio: 1 };
}

export function getMediaDisplayDimensions(
    size = state.mediaSize,
    aspectRatio = Number.isFinite(state.mediaAspectRatio) && state.mediaAspectRatio > 0 ? state.mediaAspectRatio : 1
) {
    const s = Math.max(0.1, size);
    return aspectRatio >= 1 ? { width: s, height: s / aspectRatio } : { width: s * aspectRatio, height: s };
}

export function getActiveMediaRaster() {
    const source = getMediaSource();
    if (!source || !isMediaInputShape()) return null;
    return { source, token: state.mediaVersion, center: { re: state.a0, im: state.b0 }, size: getMediaDisplayDimensions(), opacity: state.mediaOpacity };
}

function processUploadedVideoFrame(force = false) {
    const video = runtime.media.video;
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    if (!force && Math.abs(t - runtime.media.lastProcessedMediaTime) < RASTER_MEDIA_TIME_EPSILON) return false;
    state.mediaAspectRatio = getRasterSourceDimensions(video).aspectRatio;
    state.mediaVersion += 1;
    runtime.media.lastProcessedMediaTime = t;
    publishVideoPlaybackStatus();
    return true;
}

function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '--:--';
    const total = Math.floor(sec), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export const videoPlaybackUi = signal({ available: false, label: '▶ Play', status: 'No video loaded.' });

export function publishVideoPlaybackStatus() {
    const video = runtime.media.video;
    let status = state.videoStatusMessage || 'No video loaded.';
    if (video) {
        const { width, height } = getRasterSourceDimensions(video);
        const label = state.videoStatusMessage || (state.videoIsPlaying ? 'Playing' : 'Paused');
        status = `${label} · ${formatClock(video.currentTime)} / ${formatClock(video.duration)}${width && height ? ` · ${width}x${height}` : ''} · ${Math.max(1, Math.round(state.videoProcessingFps || 24))} FPS`;
    }
    videoPlaybackUi.value = { available: Boolean(video), label: state.videoIsPlaying ? '⏸ Pause' : '▶ Play', status };
}

function stopVideoLoop() {
    if (runtime.media.processingFrame) { cancelAnimationFrame(runtime.media.processingFrame); runtime.media.processingFrame = null; }
}

function runVideoLoop(now) {
    runtime.media.processingFrame = null;
    if (!runtime.media.video || !state.videoIsPlaying || !isMediaInputShape()) { publishVideoPlaybackStatus(); return; }
    if (now - runtime.media.lastProcessedWallTime >= 1000 / Math.max(1, state.videoProcessingFps || 24)) {
        if (processUploadedVideoFrame()) { runtime.media.lastProcessedWallTime = now; requestDomainRedraw(false); }
        else publishVideoPlaybackStatus();
    }
    runtime.media.processingFrame = requestAnimationFrame(runVideoLoop);
}

export function startVideoProcessingLoop() {
    stopVideoLoop();
    if (!runtime.media.video || !state.videoIsPlaying || !isMediaInputShape()) { publishVideoPlaybackStatus(); return; }
    runtime.media.lastProcessedWallTime = performance.now() - 1000 / Math.max(1, state.videoProcessingFps || 24);
    runtime.media.processingFrame = requestAnimationFrame(runVideoLoop);
    publishVideoPlaybackStatus();
}

export function pauseUploadedVideoPlayback() {
    runtime.media.video?.pause();
    state.videoIsPlaying = false;
    if (runtime.media.video) state.videoStatusMessage = 'Paused';
    stopVideoLoop();
    publishVideoPlaybackStatus();
    requestRedrawAll();
}

function startUploadedVideoPlayback() {
    const video = runtime.media.video;
    if (!video) { publishVideoPlaybackStatus(); return Promise.resolve(false); }
    state.videoStatusMessage = 'Starting playback';
    publishVideoPlaybackStatus();
    return video.play().then(() => {
        state.videoIsPlaying = true;
        state.videoStatusMessage = 'Playing';
        if (isMediaInputShape()) startVideoProcessingLoop(); else stopVideoLoop();
        publishVideoPlaybackStatus();
        requestRedrawAll();
        return true;
    }).catch(err => {
        state.videoIsPlaying = false;
        state.videoStatusMessage = 'Ready to play';
        stopVideoLoop();
        publishVideoPlaybackStatus();
        console.warn('Video playback could not start automatically:', err);
        return false;
    });
}

export function toggleUploadedVideoPlayback() {
    if (state.videoIsPlaying) pauseUploadedVideoPlayback(); else startUploadedVideoPlayback();
}

function cleanupUploadedVideo() {
    const prev = runtime.media.video, url = runtime.media.videoUrl;
    runtime.media.video = null;
    runtime.media.videoUrl = '';
    state.videoIsPlaying = false;
    state.mediaAspectRatio = 1.0;
    state.mediaVersion += 1;
    runtime.media.lastProcessedWallTime = 0;
    runtime.media.lastProcessedMediaTime = -1;
    state.videoStatusMessage = 'No video loaded.';
    stopVideoLoop();
    if (prev) { prev.pause(); prev.removeAttribute('src'); prev.load(); }
    if (url) URL.revokeObjectURL(url);
    publishVideoPlaybackStatus();
}

function loadUploadedVideoFile(file) {
    cleanupUploadedVideo();
    if (!file) return;
    const video = Object.assign(document.createElement('video'), { preload: 'auto', loop: true, muted: true, playsInline: true });
    const objectUrl = URL.createObjectURL(file);
    runtime.media.video = video;
    runtime.media.videoUrl = objectUrl;
    state.videoStatusMessage = 'Loading video';
    publishVideoPlaybackStatus();

    const isCurrent = () => runtime.media.video === video;
    video.addEventListener('loadeddata', () => {
        if (!isCurrent()) return;
        processUploadedVideoFrame(true);
        state.videoStatusMessage = 'Ready to play';
        publishVideoPlaybackStatus();
        requestRedrawAll();
        if (isMediaInputShape()) startUploadedVideoPlayback();
    }, { once: true });
    video.addEventListener('play', () => {
        if (!isCurrent()) return;
        state.videoIsPlaying = true;
        state.videoStatusMessage = 'Playing';
        if (isMediaInputShape()) startVideoProcessingLoop();
        publishVideoPlaybackStatus();
    });
    video.addEventListener('pause', () => {
        if (!isCurrent()) return;
        state.videoIsPlaying = false;
        state.videoStatusMessage = 'Paused';
        stopVideoLoop();
        processUploadedVideoFrame(true);
        publishVideoPlaybackStatus();
        requestRedrawAll();
    });
    video.addEventListener('error', () => {
        if (!isCurrent()) return;
        state.videoIsPlaying = false;
        state.videoStatusMessage = 'Could not load video.';
        stopVideoLoop();
        publishVideoPlaybackStatus();
    });
    video.src = objectUrl;
    video.load();
}

export function loadUploadedMediaFile(file) {
    if (!file) return;
    if (file.type.startsWith('video/') || /\.(mp4|webm|mov|ogg|m4v|avi|mkv)$/i.test(file.name)) {
        runtime.media.image = null;
        loadUploadedVideoFile(file);
        return;
    }
    cleanupUploadedVideo();
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
        runtime.media.image = img;
        state.mediaAspectRatio = getRasterSourceDimensions(img).aspectRatio;
        state.mediaVersion += 1;
        URL.revokeObjectURL(url);
        requestRedrawAll();
    };
    img.onerror = () => URL.revokeObjectURL(url);
    img.src = url;
}
