# Formal Verification (Bend 2)

This directory contains the [Bend 2](https://bend-lang.com/) formal specification, constitutional laws, and machine-checked proofs for the **Domain Coloring pipeline**.

## Scope

Bend proofs currently cover the **domain coloring pipeline**, including the unified z-plane camera, panning, zooming and coordinate readouts. The 3D Riemann surface renderer shares the GPU bytecode interpreter. The proofs do not cover other visualization modes.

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
   - Preserves the committed display state across preemption and replaces it only after the chain finishes. The renderer can stream progress from the working buffers. A preview cannot seed a chain extension or count as a completed frame.

3. **Law 3 — Exact High-Precision Arithmetic & Scale-Invariant Geometry**
   - Proves Knuth `two_sum` error preservation, exact bitwise 12+12 mantissa splitting, non-linear bitwise XOR GPU precision fences (`u_zeroBits`), and cancellation-free denominators.
   - Proves scale-invariant deep-zoom precision (adjacent horizontal, vertical, and diagonal pixels never collapse), exact X/Y pan roundtrips, and complex algebraic symmetries.

4. **Law 4 — Monotonic Non-Regression**
   - Proves that the acceptance gate preserves the prior profile if any measured dimension regresses. The same ordering applies across a sequence of releases.
   - The harness supplies measured profiles. A successful proof alone cannot establish a speedup on a particular device.

## Formal Proofs vs. Software Audits

Bend checks the model in `main.bend`. Its `fps_120_dispatched_cost_us` charges at most 7,883 µs of GPU time plus 450 µs of overhead. A signalled WebGL fence measures whether the browser actually finished the submitted work. The single `benchmark_harness.mjs` command checks both the model and the application.

- The mathematical and structural checks cover the Bend verdict, shader complexity, compiler behavior, camera and panel budgets. The harness compares raw floating-point GPU samples with a 110-decimal-digit BigInt reference. A separate 72-sample check uses a direct Bessel series for integer orders and checks every intermediate depth of three algebraic orbits at both 48 and 96 bits. It reports each group's minimum precision separately from the elementary function measurements.
- The Chromium run exercises the actual WebGL renderer. It checks that each resolved tile reaches the canvas, including after camera changes. It requires the requested chain depth, full tile coverage and a signalled GPU fence before counting a finished frame. Intermediate updates and the first shader startup are recorded separately. The motion run counts complete distinct views and checks the final camera against a static render.

The default aggregate runs 68 jobs at 3840×2160 with 3× sampling per axis (74,649,600 samples). Save a reference before changing the renderer, then compare the same suite on the same device. The reference supplies the random seed.

The harness uses the local app's GPU selection and WebGL context options. On hybrid Linux systems it requests the discrete GPU through switcheroo-control. It prints the requested device and the actual WebGL renderer separately. A software renderer, an NVIDIA offload request landing on another vendor, or a different renderer in the paired run invalidates the comparison.

```bash
npm run verify:bend -- aggregate 3840x2160 > /tmp/reference.log
npm run verify:bend -- aggregate 3840x2160 --compare /tmp/reference.log
```

Use `full` for the 349-job sweep, including chains up to depth 1,000 and seeded algebraic products. A full 4K sweep can take hours. Smaller dimensions are useful for checking outputs. Only a paired 4K aggregate or full run can yield a release verdict.

For a breakdown of GPU time, run `npm run verify:bend -- aggregate 3840x2160 903612 --profile`. Replace the seed with the one in your reference. The browser must support `EXT_disjoint_timer_query_webgl2`. Each job records total GPU time and the longest draw for compute, stencil, resolve and blit. The sum excludes CPU work and waiting between draws. The harness rejects disjoint measurements.

Run `npm run verify:bend -- motion 640x360 903612 --headed` to check startup in visible Google Chrome. The `cold` row times the first render in this context. The driver may have cached the shader. During startup, `maxGapMs` tracks a JavaScript timer and `maxRafGapMs` tracks animation callbacks. Both stop at the final GPU fence, before reading back and hashing the image. A browser can keep running timers while the window stops updating. Headed and profiled runs are diagnostic only.

The motion test schedules 240 different views over two seconds. It skips missed input slots and checks completion fences between inputs. Only full views observed by the deadline count. The longest gap includes both ends of the window. The final camera must still settle and match its static image. Paired release checks require matching motion protocols.

Paired runs require identical completed frame hashes. They report both the ratio of summed times and the geometric mean of individual speedups. The compiled Bend comparison uses these two ratios relative to the measured reference and compares completed views per second to six decimal places. Historical instruction ratios in `baseline-metrics.json` are in different units and cannot establish a wall-clock speedup. The precision and structural limits remain enforced. The harness also rejects regressions in the total time of any of AC, OC and AC+OC. The live 120 FPS check is independent and can reject a paired run even when Bend verifies the proofs.

## Working with Bend 2

### Installation
Both `npm run verify:bend` and `npm run build:bend` invoke `scripts/setup-bend.sh`. It installs Bend 2 on demand in `$HOME/.bend/bin`. The GPU harness uses Playwright to drive Chromium. To prepare both tools, run the following commands from the project root.

```bash
npm install
npx playwright install chromium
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

# Check the proofs and capture a GPU aggregate
npm run verify:bend
```

### Workflow for Renderer Changes
1. Capture the reference using the paired commands above. Keep the Bend specification, laws, proofs, and pinned metrics unchanged.
2. Change the renderer and run the comparison on the same device. Review individual results alongside the aggregate, including startup and the final camera after motion.
3. Run `npm run build` to verify the production bundle.
