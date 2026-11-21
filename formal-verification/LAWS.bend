# Constitutional Laws of the Domain Coloring Pipeline (Bend 2 Formal Specification)
# ==================================================================================
# Scoped strictly to the Domain Coloring pipeline: 4 broad, general, abstract
# constitutional laws — ZERO per-situation scaffolding or micro-law sprawl.
#
# CRITICAL MANDATE:
# 1. Law 1 (Minimal General Laws & Architectural Singularity) is the supreme law:
#    if we need special-case scaffolding or dual paths, the architecture is wrong.
# 2. Every law is verified BOTH formally in Bend 2 (PROOF.bend) AND empirically
#    against the actual JS/GLSL runtime (`benchmark_harness.mjs` & `npm test`).
# ==================================================================================

import Base
import ./main.bend as CP

# =====================================================================
# LAW 1 (SUPREME): ARCHITECTURAL SINGULARITY, ZERO DUAL-PATH/FALLBACKS
#                  & MINIMAL GENERAL LAWS
# =====================================================================
# The most important constitutional principle of the Domain Coloring pipeline:
#   (a) Minimal General Laws: the specification stays broad, general, and
#       abstract (`<= 4` overarching laws, strictly rejecting per-feature
#       scaffolding and legacy 81-law sprawl).
#   (b) Single Authoritative Unified Camera & Zero Fallbacks: strictly ONE
#       high-precision camera path (`unified_camera_paths == 1n`) and ZERO
#       float64-vs-BigInt threshold switches (`camera_threshold_switches == 0n`,
#       `unified_zoom_fallback_count == 0n`) at ALL zoom exponents.
#       Bans `scaleExp10 <= -7 / -10`, `floatSaturated`, `isDeepZoom`, and
#       `isDeepZoomViewport` switches across panning, zooming, sync, and readout.
#   (c) Single Universal Pipeline Closure: ALL functions, parameter tweaks,
#       Algebraic Chaining, Output Chaining, AC + OC, and fractal recurrences
#       (Mandelbrot, Newton, seeded escape/attractor orbits) execute through
#       ONE universal shader (`ShaderUniversal{}`) with `0n` switch recompiles
#       and zero dual pipelines.
law architectural_singularity_and_minimal_laws:
  for +zoom_exp: Nat
  for +cfg1: CP.AppConfig
  for +cfg2: CP.AppConfig
  for +m: Nat
  for +steps: Nat
  for +e: CP.UExpr
  for +use_seed: Bool
  for +seed_re: Nat
  for +seed_im: Nat
  for +iter_k: Nat
  for +z0: CP.Cpx
  for +c: CP.Cpx
  (
    (
      ({Nat.is_le(CP.constitutional_law_count(), CP.max_constitutional_laws()) == True{} : Bool}
        & {Nat.is_lt(CP.constitutional_law_count(), CP.legacy_sprawl_law_count()) == True{} : Bool})
      & ({CP.unified_camera_paths(zoom_exp) == 1n : Nat}
        & ({CP.camera_threshold_switches(zoom_exp) == 0n : Nat}
          & {CP.unified_zoom_fallback_count(zoom_exp) == 0n : Nat}))
    )
    & ({CP.universal_shader_of(cfg1) == CP.universal_shader_of(cfg2) : CP.UniversalShader}
      & {CP.switch_shader_recompiles(cfg1, cfg2) == 0n : Nat})
  )
  & (
    ({CP.eval_unified_chain(steps, CP.uexpr_mandelbrot(), z0, c) == CP.eval_mandelbrot(steps, z0, c) : CP.Cpx}
      & {CP.eval_unified_chain(steps, CP.uexpr_newton(), z0, c) == CP.eval_newton(steps, z0) : CP.Cpx})
    & ({CP.eval_general_orbit_mode(0n, steps, e, use_seed, seed_re, seed_im, iter_k, c) == CP.eval_seeded_chain(steps, e, use_seed, seed_re, seed_im, c) : CP.Cpx}
      & ({CP.cpx_mag(CP.eval_general_orbit_mode(1n+m, steps, e, use_seed, seed_re, seed_im, iter_k, c)) == 1n+iter_k : Nat}
        & {CP.cpx_zoom_exp(CP.eval_general_orbit_mode(1n+m, steps, e, use_seed, seed_re, seed_im, iter_k, c)) == CP.cpx_zoom_exp(c) : Nat}))
  )

# =====================================================================
# LAW 2: REAL-TIME INTERACTIVE FLUIDITY, NON-CRASH & ZERO-FLICKER
#        SOFTWARE USABILITY LAW
# =====================================================================
# For ANY function, parameter edit, AC/OC combination, transition, or live
# panning/zooming interaction at both compile/build time and render time:
#   (a) Anti-Crash Driver Complexity Ceiling: the universal shader stays
#       strictly below the safe driver/LLVM inlined statement cap (`<= 24,000`,
#       `shader_crashes_driver == False{}`), whereas legacy multi-site zeta
#       (`237,444` stmts) crashes (`True{}`).
#   (b) Bounded Compile/Build & Frame Wait + Non-Blocking GPU Fence Pacing:
#       cold compile blocks main thread `0n` us; end-to-end wait stays within
#       120 FPS budget (`<= 8,333 us`, zero dropped frames); and non-blocking
#       WebGL2 fence pacing caps in-flight GPU frames at `<= 1n` (`0n` queue
#       stalls) so panning & zooming stay fluid without input/compositor freeze.
#   (c) Zero-Blackout, Zero-Flicker & Immediate Preemption: once displayed,
#       preemption never drops the frame, 3-FBO presentation swaps atomically
#       only on completion, mid-run preemption wastes `0n` stale steps, and
#       interaction state never alters rendered pixel certificates.
law realtime_fluidity_non_crash_and_bounded_wait_law:
  for +cfg1: CP.AppConfig
  for +cfg2: CP.AppConfig
  for +req_cpu_us: Nat
  for +req_gpu_us: Nat
  for +queued_frames: Nat
  for +mode: Nat
  for +ce: Bool
  for +cc: Nat
  for +ri: Nat
  for +ns: Bool
  for +rem: Nat
  for +comp: Nat
  for +tot: Nat
  for +dd: Bool
  for +new_depth: Nat
  for +e: CP.Expr
  for +z: CP.Cpx
  for +partial: CP.Cpx
  for +prev: CP.Cpx
  for +ui: CP.UIState
  for +x: Nat
  for +y: Nat
  (
    ({CP.shader_crashes_driver(CP.universal_inlined_stmts(cfg1)) == False{} : Bool}
      & {CP.shader_crashes_driver(CP.legacy_zeta_inlined_stmts()) == True{} : Bool})
    & (
      ({CP.async_cold_block_us(cfg1) == 0n : Nat}
        & {Nat.is_le(CP.end_to_end_wait_us(cfg1, cfg2, req_cpu_us, req_gpu_us), CP.max_frame_wait_us()) == True{} : Bool})
      & ({CP.fps_120_frame_dropped(req_gpu_us) == False{} : Bool}
        & ({Nat.is_le(CP.gpu_inflight_frames(queued_frames), 1n) == True{} : Bool}
          & {CP.pan_zoom_queue_stalls(queued_frames) == 0n : Nat}))
    )
  )
  & (
    (
      ({CP.live_ui_has_display(CP.live_ui_preempt(CP.LiveUIState{mode, ce, cc, ri, True{}, ns, rem, comp, tot, dd})) == True{} : Bool}
        & {CP.live_ui_must_present(True{}, CP.live_ui_preempt(CP.LiveUIState{mode, ce, cc, ri, True{}, ns, rem, comp, tot, dd})) == True{} : Bool})
      & ({CP.live_ui_remaining_steps(CP.live_ui_switch_stage_fn(CP.LiveUIState{mode, ce, cc, ri, True{}, ns, rem, comp, tot, dd}, new_depth)) == 1n+new_depth : Nat}
        & {CP.live_ui_completed_steps(CP.live_ui_switch_stage_fn(CP.LiveUIState{mode, ce, cc, ri, True{}, ns, rem, comp, tot, dd}, new_depth)) == 0n : Nat})
    )
    & (
      ({CP.fbo_present_on_completion(1n+rem, partial, prev) == prev : CP.Cpx}
        & {CP.fbo_present_on_completion(0n, CP.eval_full_chain(tot, e, z), prev) == CP.eval_full_chain(tot, e, z) : CP.Cpx})
      & ({CP.preempt_stale_steps_wasted(rem) == 0n : Nat}
        & {CP.render_ui_state(CP.ui_set_interacting(ui, True{}), x, y) == CP.render_ui_state(CP.ui_set_interacting(ui, False{}), x, y) : CP.PixelCert})
    )
  )

# =====================================================================
# LAW 3: EXACT HIGH-PRECISION ARITHMETIC & SCALE-INVARIANT GEOMETRY LAW
# =====================================================================
# Unifies all numerical exactness, bitwise GPU barrier, deep-zoom geometry,
# and algebraic symmetry invariants:
#   (a) Error-Free Transformations & Bitwise XOR GPU Precision Fences:
#       Knuth `two_sum` preserves sub-ULP limbs, bitwise 12+12 mantissa split
#       avoids Dekker FMA error, non-linear bitwise XOR barriers prevent
#       associative GPU reassociation collapse, and direct denominators avoid
#       pole cancellation.
#   (b) Scale-Invariant Deep-Zoom Non-Collapse & Pan Roundtrip: across ALL
#       zoom scales (`10^0..10^-100+`), mantissa precision is >= 384 bits,
#       adjacent X/Y/diagonal pixels never collapse, X/Y panning roundtrips
#       are cancellation-free, and every chain/stress walk preserves exact scale.
#   (c) Signed Complex Algebra & Fused Symmetry: negation/conjugation are
#       involutive, squaring equals self-multiplication, and fused `cpx_mul`
#       is extensionally identical to standard `cpx_mul`.
law exact_precision_arithmetic_and_scale_invariance_law:
  for +a_hi: Nat
  for +a_lo: Nat
  for +b: Nat
  for +p: Nat
  for +prec: Nat
  for +d: Nat
  for +cr: Nat
  for +ci: Nat
  for +px: Nat
  for +py: Nat
  for +zoom_exp: Nat
  for +delta: Nat
  for +x: Nat
  for +y: Nat
  for +scenes: Nat
  for +seed: Nat
  for +mode: CP.RenderMode
  for +pal: CP.Palette
  for +steps: Nat
  for +e: CP.Expr
  for +z: CP.Cpx
  for +r: CP.SReal
  for +ca: CP.Cpx
  for +cb: CP.Cpx
  (
    (
      ({Nat.is_lt(CP.quick_two_sum_violated_total(1n+p, b), CP.knuth_two_sum_total(b, 1n+p)) == True{} : Bool}
        & {Nat.add(CP.bitwise_split_hi(a_hi, a_lo), CP.bitwise_split_lo(a_hi, a_lo)) == Nat.add(a_hi, a_lo) : Nat})
      & {Nat.is_lt(CP.bitwise_split_hi(a_hi, 1n+p), CP.dekker_fma_hi(a_hi, 1n+p)) == True{} : Bool}
    )
    & (
      ({CP.fenced_two_sum_err(a_hi, 1n+p) == 1n+p : Nat}
        & {Nat.is_lt(CP.unfenced_two_sum_err(a_hi, 1n+p), CP.fenced_two_sum_err(a_hi, 1n+p)) == True{} : Bool})
      & {Nat.is_lt(CP.tan_double_angle_denom_bits(prec, 1n+d), CP.tan_direct_denom_bits(prec, 1n+d)) == True{} : Bool}
    )
  )
  & (
    (
      (
        ({Nat.is_ge(CP.mantissa_bits(zoom_exp), 384n) == True{} : Bool}
          & {CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, y)) == False{} : Bool})
        & ({CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, 1n+y)) == False{} : Bool}
          & {CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, 1n+y)) == False{} : Bool})
      )
      & (
        ({CP.sample_pixel(CP.cam_unpan_x(CP.cam_pan_x(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx}
          & {CP.sample_pixel(CP.cam_unpan_y(CP.cam_pan_y(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx})
        & ({CP.cpx_zoom_exp(CP.eval_full_chain(steps, e, z)) == CP.cpx_zoom_exp(z) : Nat}
          & {CP.pixel_cert_zoom_exp(CP.render_pixel(mode, pal, CP.stress_walk_scenes(scenes, CP.Camera{cr, ci, px, py, zoom_exp}, seed), x, y)) == CP.cam_zoom_exp(CP.stress_walk_scenes(scenes, CP.Camera{cr, ci, px, py, zoom_exp}, seed)) : Nat})
      )
    )
    & (
      ({CP.sneg(CP.sneg(r)) == r : CP.SReal}
        & {CP.ssq(r) == CP.smul(r, r) : CP.SReal})
      & (({CP.cpx_conj(CP.cpx_conj(ca)) == ca : CP.Cpx}
        & {CP.cpx_sq(ca) == CP.cpx_mul(ca, ca) : CP.Cpx})
        & {CP.eval_cpx_mul_fused(ca, cb) == CP.cpx_mul(ca, cb) : CP.Cpx})
    )
  )

# =====================================================================
# LAW 4: UNIVERSAL BYTECODE VM, COMPOSITIONAL CHAINING & RENDERING
#        DOMINANCE LAW
# =====================================================================
# Unifies execution soundness and steady-state rendering dominance:
#   (a) General Bytecode VM, Stage Tape & AST Composition Soundness.
#   (b) Output Chaining `f^(N)(z)`, Multi-Pass Ping-Pong FBO Batching,
#       Collapsed Unary Chains, and 96-Bit Fixed-Point Shortcut Equivalence.
#   (c) Parallel Quadtree Coverage (`4^depth`), 8192px SSAA Sharpness,
#       Cauchy-Riemann Differential Shading, and Strict V2-over-V1 Throughput
#       Dominance across all primitives, ASTs, chains, and zoom scales.
law universal_vm_composition_and_rendering_dominance_law:
  for +ue: CP.UExpr
  for +st: CP.CpxStack
  for +z: CP.Cpx
  for +c: CP.Cpx
  for +ta: CP.StageTape
  for +tb: CP.StageTape
  for +f: CP.Expr
  for +g: CP.Expr
  for +passes: Nat
  for +batch_size: Nat
  for +steps: Nat
  for +op: CP.Prim
  for +e: CP.Expr
  for +depth: Nat
  for +mode: CP.RenderMode
  for +pal: CP.Palette
  for +cam: CP.Camera
  for +x0: Nat
  for +y0: Nat
  for +ssaa_tier: Nat
  for +zoom_exp: Nat
  (
    (
      ({CP.eval_bc(CP.compile_uexpr(ue), st, z, c) == CP.SPush{CP.eval_uexpr(ue, z, c), st} : CP.CpxStack}
        & {CP.eval_stage_tape(CP.compose_stage_tape(ta, tb), z) == CP.eval_stage_tape(tb, CP.eval_stage_tape(ta, z)) : CP.Cpx})
      & {CP.eval_expr(CP.compose_expr(f, g), z) == CP.eval_expr(f, CP.eval_expr(g, z)) : CP.Cpx}
    )
    & (
      ({CP.eval_full_chain(steps, e, z) == CP.eval_expr(CP.unfold_full_chain(steps, e), z) : CP.Cpx}
        & {CP.run_fbo_batches_full(passes, batch_size, e, z) == CP.eval_full_chain(Nat.mul(passes, batch_size), e, z) : CP.Cpx})
      & ({CP.eval_unary_chain(steps, op, CP.eval_expr(e, z)) == CP.eval_expr(CP.unfold_unary_chain(steps, op, e), z) : CP.Cpx}
        & {CP.eval_fixed_point_orbit(steps, z) == z : CP.Cpx})
    )
  )
  & (
    (
      ({CP.image_pixels(CP.render_quadtree(depth, mode, pal, cam, x0, y0)) == CP.pow4(depth) : Nat}
        & {Nat.is_lt(CP.legacy_clamped_tex_cap(), CP.ssaa_effective_tex_cap()) == True{} : Bool})
      & ({Nat.is_lt(CP.ssaa_subpixel_ring_filter_scale(ssaa_tier), CP.legacy_blurred_ring_filter_scale(ssaa_tier)) == True{} : Bool}
        & {Nat.is_lt(CP.cr_differential_ssaa_display_cost(CP.limbs_for_zoom(zoom_exp)), CP.full_4tap_transcendental_display_cost(CP.limbs_for_zoom(zoom_exp))) == True{} : Bool})
    )
    & (
      (
        ({Nat.is_lt(CP.prim_cost_opt(op, zoom_exp), CP.prim_cost_naive(op, zoom_exp)) == True{} : Bool}
          & {Nat.is_le(CP.expr_cost_opt(e, zoom_exp), CP.expr_cost_naive(e, zoom_exp)) == True{} : Bool})
        & {Nat.is_lt(CP.pipeline_v2_cost(steps, e, zoom_exp), CP.pipeline_v1_cost(steps, e, zoom_exp)) == True{} : Bool}
      )
      & (
        ({Nat.is_lt(CP.fused_cpx_mul_word_cost(CP.limbs_for_zoom(zoom_exp)), CP.unfused_cpx_mul_word_cost(CP.limbs_for_zoom(zoom_exp))) == True{} : Bool}
          & {Nat.is_lt(CP.fused_sos_word_cost(CP.limbs_for_zoom(zoom_exp)), CP.unfused_sos_word_cost(CP.limbs_for_zoom(zoom_exp))) == True{} : Bool})
        & ({Nat.is_lt(CP.div_graded_word_cost(CP.limbs_for_zoom(zoom_exp)), CP.div_naive_word_cost(CP.limbs_for_zoom(zoom_exp))) == True{} : Bool}
          & {Nat.is_lt(CP.shade_domain_fast_cost(CP.limbs_for_zoom(zoom_exp)), CP.shade_domain_naive_cost(CP.limbs_for_zoom(zoom_exp))) == True{} : Bool})
      )
    )
  )
