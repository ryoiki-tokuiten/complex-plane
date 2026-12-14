/**
 * Shared WebGL2 program compilation & parallel shader link pipeline.
 * All complex math GLSL now lives exclusively in ./gpu-math-core.js.
 */

function beginProgramLink(gl, vertexSource, fragmentSource) {
    if (gl.isContextLost()) throw new Error('Cannot compile WebGL program after context loss.');
    const vertexShader = gl.createShader(gl.VERTEX_SHADER);
    const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vertexShader || !fragmentShader) {
        if (vertexShader) gl.deleteShader(vertexShader);
        if (fragmentShader) gl.deleteShader(fragmentShader);
        throw new Error('WebGL failed to allocate shaders.');
    }
    gl.shaderSource(vertexShader, vertexSource);
    gl.shaderSource(fragmentShader, fragmentSource);
    gl.compileShader(vertexShader);
    gl.compileShader(fragmentShader);

    const program = gl.createProgram();
    if (!program) {
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        throw new Error('WebGL failed to allocate a program.');
    }
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    return { program, vertexShader, fragmentShader };
}

function finishProgramLink(gl, entry, label = '') {
    const { program, vertexShader, fragmentShader } = entry;
    const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
    if (!linked) {
        const vsLog = !gl.getShaderParameter(vertexShader, gl.COMPILE_STATUS) ? (gl.getShaderInfoLog(vertexShader) || '') : '';
        const fsLog = !gl.getShaderParameter(fragmentShader, gl.COMPILE_STATUS) ? (gl.getShaderInfoLog(fragmentShader) || '') : '';
        const progLog = gl.getProgramInfoLog(program) || 'No linker diagnostic was provided.';
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        gl.deleteProgram(program);
        const tag = label ? ` [${label}]` : '';
        throw new Error(`WebGL shader/program error${tag}: ${vsLog || fsLog || progLog}`);
    }
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    return program;
}

export function createWebGLProgramShared(gl, vertexSource, fragmentSource) {
    return finishProgramLink(gl, beginProgramLink(gl, vertexSource, fragmentSource));
}

/**
 * Global reusable WebGL program pipeline with KHR_parallel_shader_compile
 * non-blocking link polling and fail-fast diagnostics.
 */
export class WebGLProgramPipeline {
    constructor(gl) {
        if (!gl) throw new Error('WebGLProgramPipeline requires a WebGL rendering context.');
        this.gl = gl;
        this.parallelExt = typeof gl.getExtension === 'function'
            ? gl.getExtension('KHR_parallel_shader_compile')
            : null;
        this.ready = new Map();
        this.pending = new Map();
        this.stats = { compilesStarted: 0, compilesCompleted: 0, syncFinalizations: 0 };
    }

    has(key) { return this.ready.has(key); }
    get(key) { return this.ready.get(key) || null; }

    startCompile(key, vertexSource, fragmentSource, onBuildMetadata = null) {
        if (this.ready.has(key) || this.pending.has(key)) return;
        const linked = beginProgramLink(this.gl, vertexSource, fragmentSource);
        this.stats.compilesStarted++;
        this.pending.set(key, { ...linked, onBuildMetadata });
    }

    #finalizeEntry(key, entry) {
        this.pending.delete(key);
        const program = finishProgramLink(this.gl, entry, key);
        const value = typeof entry.onBuildMetadata === 'function' ? entry.onBuildMetadata(this.gl, program) : { program };
        this.ready.set(key, value);
        this.stats.compilesCompleted++;
        return value;
    }

    poll(key) {
        if (this.ready.has(key)) return this.ready.get(key);
        const entry = this.pending.get(key);
        if (!entry) return null;
        if (this.parallelExt && !this.gl.getProgramParameter(entry.program, this.parallelExt.COMPLETION_STATUS_KHR)) {
            return null;
        }
        return this.#finalizeEntry(key, entry);
    }

    pollAll() {
        for (const key of Array.from(this.pending.keys())) this.poll(key);
    }

    getOrCompileSync(key, buildSources, onBuildMetadata = null) {
        const existing = this.ready.get(key);
        if (existing) return existing;
        let entry = this.pending.get(key);
        if (!entry) {
            const [vsSrc, fsSrc] = typeof buildSources === 'function' ? buildSources() : buildSources;
            this.startCompile(key, vsSrc, fsSrc, onBuildMetadata);
            entry = this.pending.get(key);
        }
        this.stats.syncFinalizations++;
        return this.#finalizeEntry(key, entry);
    }

    dispose() {
        const gl = this.gl;
        if (gl && typeof gl.isContextLost === 'function' && !gl.isContextLost()) {
            for (const entry of this.pending.values()) {
                if (entry.vertexShader) gl.deleteShader(entry.vertexShader);
                if (entry.fragmentShader) gl.deleteShader(entry.fragmentShader);
                if (entry.program) gl.deleteProgram(entry.program);
            }
            for (const value of this.ready.values()) {
                const prog = value?.program || value?.prog?.program;
                if (prog) gl.deleteProgram(prog);
            }
        }
        this.pending.clear();
        this.ready.clear();
    }
}
