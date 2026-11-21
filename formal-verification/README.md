# Formal Verification (Bend 2)

This directory contains the [Bend 2](https://bend-lang.com/) formal specification, constitutional laws, and machine-checked proofs for the **Domain Coloring pipeline**.

## Scope

Formal verification is currently scoped **strictly to the Domain Coloring pipeline** (including its unified $z$-plane camera pan/zoom/readout path). Other visualization modes (2D conformal mappings, streamlines, Cauchy integration, Laplace/Fourier transforms, real plots, discrete sequences) are verified via the unit test suite (`npm test`), though the 3D Riemann Surface renderer shares the same zero-recompile GPU bytecode VM.

## Files

| File | Role |
| :--- | :--- |
| `main.bend` | Formal model and executable state machine of the Domain Coloring pipeline (error-free transforms, bitwise XOR GPU barriers, unified camera geometry, bytecode VM, stage tape, 3-FBO live UI controller, non-blocking GPU fence pacing, and throughput cost models). Compiled directly to `js/rendering/bend_engine.mjs` for live runtime use. |
| `LAWS.bend` | The **4 Constitutional Laws** that every change to the Domain Coloring pipeline must satisfy. |
| `PROOF.bend` | Machine-checked Bend 2 proofs of all 4 laws (zero `?TODO`, zero `@unsafe`). |

`PROOF.bendtt` is a local build artifact generated when compiling proofs and is git-ignored.

## The 4 Constitutional Laws

1. **Law 1 (Supreme) — Architectural Singularity, Zero Dual Paths & Minimal General Laws**
   - Keeps the specification minimal and abstract ($\le 4$ overarching laws; rejects per-case scaffolding).
   - Enforces strictly **one** authoritative high-precision camera path (`unified_camera_paths == 1`) with **zero** float64/BigInt threshold switches (`camera_threshold_switches == 0`, `unified_zoom_fallback_count == 0`).
   - Enforces strictly **one** universal compute shader (`VM_UNIVERSAL`) with **zero** shader recompiles across all functions, parameter edits, Algebraic Chaining (AC), Output Chaining (OC), AC + OC, and fractal recurrences (Mandelbrot, Newton, seeded orbits).

2. **Law 2 — Real-Time Interactive Fluidity, Non-Crash & Zero-Flicker Usability**
   - Bounds shader complexity strictly below the GPU driver/LLVM crash ceiling ($\le 24{,}000$ inlined statements).
   - Guarantees non-blocking cold compilation (`0 µs` main-thread compile block) and bounded frame wait ($\le 8{,}333\,\mu\text{s}$).
   - Caps in-flight GPU compute frames to $\le 1$ via non-blocking WebGL2 fence pacing (`0` pan/zoom queue stalls).
   - Proves 3-FBO atomic presentation (never displays partial chaining depth or blackouts) and immediate preemption with `0` wasted stale steps.

3. **Law 3 — Exact High-Precision Arithmetic & Scale-Invariant Geometry**
   - Proves Knuth `two_sum` error preservation, exact bitwise 12+12 mantissa splitting, non-linear bitwise XOR GPU precision fences (`u_zeroBits`), and cancellation-free denominators.
   - Proves scale-invariant deep-zoom precision (adjacent horizontal, vertical, and diagonal pixels never collapse), exact X/Y pan roundtrips, and complex algebraic symmetries.

4. **Law 4 — Universal Bytecode VM, Compositional Chaining & Rendering Dominance**
   - Proves stack bytecode compiler soundness, stage-tape/AST composition, output chaining unfolding, multi-pass FBO batch equivalence, and fixed-point orbit shortcuts.
   - Proves quadtree coverage ($4^{\text{depth}}$), 8192px SSAA sharpness, Cauchy-Riemann differential display efficiency, and strict steady-state throughput dominance over the baseline pipeline.

## Formal Proofs vs. Software Audits

Bend 2 proves the mathematical and structural invariants over the formal model in `main.bend`. To ensure the actual JavaScript and GLSL implementation matches the specification (and cannot drift from the proofs), `npm run verify:bend` pairs the Bend proof checker with a 9-stage empirical harness (`benchmark_harness.mjs`) and unit tests (`test/gpu-bytecode-and-zero-recompile.test.js`) that inspect the real runtime code:

- Counts actual inlined GLSL statements in `VM_UNIVERSAL` (`<= 24,000`) and verifies single-call-site dispatch for heavy special functions.
- Compiles all 20 built-in functions, parameter edits, Taylor expansions, derivatives, AC, OC, AC + OC, and custom expressions and asserts every configuration maps to `VM_UNIVERSAL` in `< 5 ms`.
- Audits 96-bit quad-single arithmetic against a 132-bit BigInt complex oracle down to $10^{-36}$.
- Statically bans prohibited regressions in JS/GLSL: dual camera thresholds (`floatSaturated`, `isDeepZoom`, `isDeepZoomViewport`, `scaleExp10 <= -7/-10`), blocking GPU waits (`clientWaitSync`), associative additive fences (`x + u_zero`), and legacy per-function shader codegen.

## Working with Bend 2

### Installation
Bend 2 is installed automatically on demand by `scripts/setup-bend.sh` (also invoked by `npm run verify:bend`, `npm run build:bend`, and `scripts/ensure-wasm.mjs` during `npm run dev` / `npm run build`). It installs the official `bend` binary into `$HOME/.bend/bin/bend` (and symlinks `/usr/local/bin/bend` if writable):

```bash
bash scripts/setup-bend.sh
```

To use `bend` directly in your shell without npm scripts, ensure `$HOME/.bend/bin` is on your `PATH`:

```bash
export PATH="$HOME/.bend/bin:$PATH"
bend version
```

### Common Commands

```bash
# Check all 4 laws directly with Bend 2
bend formal-verification/PROOF.bend

# Check with Bend's mathematical validity verdict
bend formal-verification/PROOF.bend --verdict

# Recompile main.bend -> js/rendering/bend_engine.mjs (after editing .bend files)
npm run build:bend

# Run full Bend proof check + 9-stage empirical JS/GLSL verification harness
npm run verify:bend

# Run the unit test suite (including bytecode VM and static invariant tests)
npm test
```

### Workflow for Changes
1. Edit `main.bend`, `LAWS.bend`, and/or `PROOF.bend` (keep changes general and aligned with the 4 Constitutional Laws).
2. Run `npm run build:bend` to verify proofs and regenerate `js/rendering/bend_engine.mjs`.
3. Run `npm run verify:bend && npm test` to confirm formal proofs, empirical benchmarks, static GLSL/camera audits, and unit tests all pass.
