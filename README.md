# Complex Function Analysis & Visualization

![Example](./Example1.png)

![Example](./Example2.png)

![Example](./Example3.png)

A client-side mathematical library and interactive visualization workstation for complex analysis, conformal geometry, dynamical systems, integral transforms, and high-precision domain coloring in the browser.

## Complex Function Library & Composition

All visualization modes evaluate functions through a shared mathematical core covering elementary, special, algebraic, and recursive complex maps:

- **20 Built-In Functions:** `sin`, `cos`, `tan`, `sec`, `sinh`, `cosh`, `tanh`, `exp`, `ln`, `asin`, `atan`, `gamma`, `loggamma`, `bessel` ($J_\nu(z)$ with complex order), `zeta` (Dirichlet series), `zeta_ac` (analytic continuation via functional equation), Möbius transformations $\frac{az+b}{cz+d}$, fractional/complex powers $z^n$, arbitrary-degree polynomials $\sum a_k z^k$, and `identity`.
- **Custom Expressions & Calculus:** Recursive-descent parser and bytecode compiler supporting arbitrary complex expressions, complex derivatives $f'(z)$, configurable logarithm/exponential bases, movable branch cuts, and interactive Taylor series approximations $\sum \frac{f^{(k)}(z_0)}{k!}(z - z_0)^k$ around arbitrary centers.
- **Algebraic Chaining (AC):** Feed a custom input expression (e.g. $z^2 + 1$) into an arbitrary sum of complex-weighted terms, where each term is a product of factors and each factor can combine any built-in function, an optional inner chained function, complex/fractional powers, reciprocals ($1/w$), $\ln$, and $\exp$.
- **Output Chaining (OC):** Compose any function, custom expression, or full Algebraic Chaining map recursively as $f^{(N)}(z)$ across arbitrary iteration depths, supporting both standard recursion and seeded dynamical orbits.

## Visualization Modes

### 1. Domain Coloring (Unified 96-Bit GPU Pipeline)
Domain coloring renders the $z$-plane continuously by encoding phase (argument) and modulus (magnitude, iso-modulus rings, and contour lines) directly on the GPU:

- **Single Universal Shader (`VM_UNIVERSAL`):** Every built-in function, parameter change, Taylor expansion, custom expression, Algebraic Chaining expression, Output Chaining depth, and fractal recurrence compiles on the CPU into a compact stack-based bytecode program uploaded to a Uniform Buffer Object in microseconds. Switching functions or parameters requires **zero shader recompiles**.
- **Single Authoritative Deep-Zoom Camera:** Panning, zooming, GPU upload, and coordinate readouts operate on one BigInt fixed-point camera (~110 decimal digits on the CPU) with zero float64/BigInt threshold switches. Coordinates and pixel steps are split into 4-limb quad-single floats (~96 bits / ~29 decimal digits of mantissa precision) on the GPU, protected from shader-compiler reassociation by Knuth `two_sum` error-free transforms and non-linear bitwise XOR barriers (`uintBitsToFloat(floatBitsToUint(x) ^ u_zeroBits)`).
- **Streaming domain coloring** uses two floating-point work buffers and a third buffer for completed state. The same shader supplies previews and finished tiles. When you pan or zoom, new tiles appear as they render. The tile and step indicator marks work in progress. The renderer publishes the complete image after the last tile finishes. A non-blocking WebGL2 fence limits pending GPU work. At 4K with 3× Extreme, tiling preserves all 11,520 × 6,480 samples within the 8,192-pixel texture limit.

#### Choosing a GPU

Run `npm start` to open the local app. On Linux laptops with switcheroo-control, Vite requests a discrete GPU before opening the browser. It uses a separate Chrome or Chromium profile when offloading so an existing browser process cannot take over the launch. An explicit `BROWSER` setting takes precedence. The Vite **open** command uses the same launcher.

For an ordinary web link the page requests high performance through WebGL. The browser and OS choose the adapter. Right-click the z-plane and open **Domain coloring** to see which GPU the canvas reports, when the browser exposes its name.

The first time you enable domain coloring, Chrome on NVIDIA can stop repainting for several seconds while preparing the shader. Vite reuses the app profile so later launches can use the cache. Full 4K frames at 3× Extreme currently fall short of the 120 FPS target.

#### Formal Verification in Bend 2 (`formal-verification/`)
Bend 2 checks the four laws in the formal model. The [verification harness](formal-verification/README.md) measures the running renderer separately.

1. **Law 1 (Supreme) — Architectural Singularity & Minimal General Laws:** Enforces minimal abstract rules ($\le 4$ overarching laws, no per-case scaffolding), strictly one unified camera path with zero threshold switches or zoom fallbacks at any magnification, and strictly one universal shader with zero switch recompiles across all functions, AC/OC compositions, and fractal recurrences.
2. **Law 2 — Interactive fluidity and display integrity** bounds shader complexity and queue depth, preserves the committed display on preemption, and specifies an 8,333 µs frame budget. The live motion check counts completed views during continuous input.
3. **Law 3 — Exact High-Precision Arithmetic & Scale Invariance:** Proves Knuth `two_sum` error preservation, exact bitwise 12+12 mantissa splits, bitwise XOR GPU fences, direct pole denominators, non-collapsing adjacent pixels, exact X/Y pan roundtrips, and complex algebraic symmetries across arbitrary zoom exponents.
4. **Law 4 — Monotonic non-regression** proves that the acceptance gate preserves the previous profile if any measured dimension regresses.

### 2. 2D Conformal Mappings, Shapes & Image Transforms
- **Dual-Plane Mapping:** Maps Cartesian, polar, and log-Cartesian grids, parametric curves, radial discrete steps, and freehand drawn shapes from the $z$-plane onto the $w$-plane in real time.
- **WebGL Image Mapping:** Warps uploaded images through complex functions using an adaptive subdivision mesh with work-budget controls and automatic omission of singular pole triangles.
- **Grid Fold & Branch Separation:** Detects and separates overlapping mapped sheets and folds on multi-valued or non-injective maps.

### 3. Analytic & Differential Analysis
- **Feature Detection & Root Finding:** Locates zeros, poles, and critical points ($f'(z) = 0$) over the active viewport, alongside dedicated polynomial root finding verified against Vieta identities.
- **Cauchy Contour Integrals & Residues:** Evaluates $\oint_\gamma f(z)\,dz$ along interactive closed contours and displays enclosed singularities and residue contributions.
- **Local Geometry & Flow:** Renders Tissot indicatrices (scaled by $|f'(z)|$ to show local conformal stretching and rotation), complex vector fields, animated streamlines, and interactive hover probes.

### 4. Discrete Sequences & Dynamic Plotting
- **Sequence Generators:** Supports arithmetic, geometric, prime, Gaussian prime, and custom filtered formula sequences with synchronized free-symbol bindings.
- **Dynamic Plotting:** Evaluates and visualizes mapped discrete point sets, partial sums, products, and convergent series aggregates directly on the complex plane.

### 5. Fractals & Dynamical Systems
- **Native Unified Recurrences:** Mandelbrot ($z^2 + c$), Newton root-finding basins, Mandelbrot-Sine ($c \sin z$), and general seeded escape/attractor orbits execute directly on the unified 96-bit domain coloring pipeline with zero separate fractal shaders, supporting value, escape-time, and attractor potential coloring.

### 6. 3D Surfaces, Riemann Geometry & Real Plots
- **Riemann Surfaces:** Interactive Three.js 3D multi-sheet surfaces for multi-valued functions (e.g., $\ln z$, $z^{1/n}$), powered by the same zero-recompile universal GPU bytecode VM.
- **Riemann Sphere & 3D Manifolds:** Stereographic projection onto the Riemann sphere and a registry of interactive 3D manifolds with smooth morphing transformations.
- **Real Plots:** 3D height/color surfaces for $\operatorname{Re}(f)$, $\operatorname{Im}(f)$, and $|f|$, paired with 2D contour plots and transformation graphs.

### 7. Laplace & Fourier Transforms
- **Laplace $s$-Plane Surface:** Interactive 3D magnitude and phase surfaces of $F(s)$ showing pole-zero topography and the Fourier slice along $s = i\omega$.
- **Fourier Analysis:** Animated winding-frequency curves, center-of-mass trajectories, 3D Fourier pipeline views, and frequency spectrum panels.

## Architecture & Development

All math, rendering, and formal verification artifacts live in a self-contained client-side codebase:

- **`js/math/` & `js/analysis/`:** Complex evaluator, expression parser, GPU stack bytecode compiler, Cauchy integration, feature detection, streamlines, Tissot indicatrices, discrete sources, and Laplace/Fourier transforms.
- **`js/rendering/`:** Unified WebGL2 96-bit domain coloring engine, WebGL Riemann surface & image-mesh renderers, Three.js 3D surfaces/manifolds, 2D planar canvas renderer, and the compiled Bend 2 live UI controller (`bend_engine.mjs`).
- **`js/native/`** connects the JavaScript and BigInt math modules to the UI and compute workers.
- **`formal-verification/`:** Formal Bend 2 specification (`main.bend`, `LAWS.bend`, `PROOF.bend`).
- [Bend and GPU verification](formal-verification/README.md) covers compiler and shader limits, high-precision readback, completed 4K frame timing and motion.

```bash
npm install
npm start            # Start Vite and open the local app
npm run dev          # Start the Vite dev server
npx playwright install chromium  # One-time browser setup for GPU measurements
npm run verify:bend  # Check Bend 2 proofs and capture a 4K GPU aggregate
npm run build:bend   # Recompile Bend 2 engine to js/rendering/bend_engine.mjs
npm run build        # Build production bundle
```
