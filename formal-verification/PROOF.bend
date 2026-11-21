# Machine-Checked Formal Proofs of the 4 Constitutional Domain Coloring Laws
# ===========================================================================
# Zero `?TODO`, zero `@unsafe`. Every proof is checked by Bend 2.0.40.

import Base
import ./main.bend as CP
import ./LAWS.bend as Laws

# =====================================================================
# 0. FOUNDATIONAL ARITHMETIC & BOOLEAN LEMMAS
# =====================================================================

def add_succ_r(a: Nat, +b: Nat) -> {Nat.add(a, 1n+b) == 1n+Nat.add(a, b) : Nat}:
  match a:
    case 0n:
      {==}
    case 1n++p:
      %add_succ_r(p, b) : {1n+Nat.add(p, 1n+b) == 1n+_ : Nat}
      {==}

def sub_zero_r(px: Nat) -> {Nat.sub(px, 0n) == px : Nat}:
  match px:
    case 0n:
      {==}
    case 1n+p:
      {==}

def add_sub_cancel(delta: Nat, px: Nat) -> {Nat.sub(Nat.add(delta, px), delta) == px : Nat}:
  match delta:
    case 0n:
      sub_zero_r(px)
    case 1n+d:
      add_sub_cancel(d, px)

def neq_succ_self(n: Nat) -> {Nat.is_eq(n, 1n+n) == False{} : Bool}:
  match n:
    case 0n:
      {==}
    case 1n+p:
      neq_succ_self(p)

def zero_le(b: Nat) -> {Nat.is_le(0n, b) == True{} : Bool}:
  match b:
    case 0n:
      {==}
    case 1n+q:
      {==}

def ge_zero(a: Nat) -> {Nat.is_ge(a, 0n) == True{} : Bool}:
  match a:
    case 0n:
      {==}
    case 1n+p:
      {==}

def le_add_right(a: Nat, b: Nat) -> {Nat.is_le(a, Nat.add(a, b)) == True{} : Bool}:
  match a:
    case 0n:
      zero_le(b)
    case 1n+p:
      le_add_right(p, b)

def lt_add_succ(a: Nat, b: Nat) -> {Nat.is_lt(a, Nat.add(a, 1n+b)) == True{} : Bool}:
  match a:
    case 0n:
      {==}
    case 1n+p:
      lt_add_succ(p, b)

def min_le_r(a: Nat, b: Nat) -> {Nat.is_le(Nat.min(a, b), b) == True{} : Bool}:
  match a b:
    case 0n 0n:
      {==}
    case 0n 1n+q:
      {==}
    case 1n+p 0n:
      {==}
    case 1n+p 1n+q:
      min_le_r(p, q)

def zero_not_gt(n: Nat) -> {Nat.is_gt(0n, n) == False{} : Bool}:
  match n:
    case 0n:
      {==}
    case 1n+_:
      {==}

def min_le_add_l(y: Nat, k2: Nat, +q: Nat) -> {Nat.is_le(Nat.min(y, k2), Nat.add(q, k2)) == True{} : Bool}:
  match y k2:
    case 0n k2:
      zero_le(Nat.add(q, k2))
    case 1n+_ 0n:
      zero_le(Nat.add(q, 0n))
    case 1n+yp 1n++k2p:
      %Equal.sym(Nat, Nat.add(q, 1n+k2p), 1n+Nat.add(q, k2p), add_succ_r(q, k2p)) : {Nat.is_le(1n+Nat.min(yp, k2p), _) == True{} : Bool}
      min_le_add_l(yp, k2p, q)

def min_add_le(x: Nat, k1: Nat, y: Nat, k2: Nat) -> {Nat.is_le(Nat.add(Nat.min(x, k1), Nat.min(y, k2)), Nat.add(k1, k2)) == True{} : Bool}:
  match x k1:
    case 0n q:
      min_le_add_l(y, k2, q)
    case 1n+_ 0n:
      min_le_r(y, k2)
    case 1n+xp 1n+k1p:
      min_add_le(xp, k1p, y, k2)

def not_gt_min_r(x: Nat, m: Nat) -> {Nat.is_gt(Nat.min(x, m), m) == False{} : Bool}:
  match x m:
    case 0n m:
      zero_not_gt(m)
    case 1n+_ 0n:
      {==}
    case 1n+p 1n+q:
      not_gt_min_r(p, q)

def not_gt_add_const_left(k: Nat, a: Nat, b: Nat, h: {Nat.is_gt(a, b) == False{} : Bool}) -> {Nat.is_gt(Nat.add(k, a), Nat.add(k, b)) == False{} : Bool}:
  match k:
    case 0n:
      h
    case 1n+p:
      not_gt_add_const_left(p, a, b, h)

def and_false_r(b: Bool) -> {Bool.and(b, False{}) == False{} : Bool}:
  match b:
    case False{}:
      {==}
    case True{}:
      {==}

# =====================================================================
# 1. PROOF OF LAW 1 (SUPREME): ARCHITECTURAL SINGULARITY & MINIMAL LAWS
# =====================================================================

def mandelbrot_unified(steps: Nat, +z0: CP.Cpx, +c: CP.Cpx) -> {CP.eval_unified_chain(steps, CP.uexpr_mandelbrot(), z0, c) == CP.eval_mandelbrot(steps, z0, c) : CP.Cpx}:
  match steps:
    case 0n:
      {==}
    case 1n++p:
      %mandelbrot_unified(p, z0, c) : {CP.cpx_add(CP.cpx_sq(CP.eval_unified_chain(p, CP.uexpr_mandelbrot(), z0, c)), c) == CP.cpx_add(CP.cpx_sq(_), c) : CP.Cpx}
      {==}

def newton_unified(steps: Nat, +z0: CP.Cpx, +c: CP.Cpx) -> {CP.eval_unified_chain(steps, CP.uexpr_newton(), z0, c) == CP.eval_newton(steps, z0) : CP.Cpx}:
  match steps:
    case 0n:
      {==}
    case 1n++p:
      %newton_unified(p, z0, c) : {CP.cpx_add(CP.eval_unified_chain(p, CP.uexpr_newton(), z0, c), CP.cpx_rcp(CP.cpx_sq(CP.eval_unified_chain(p, CP.uexpr_newton(), z0, c)))) == CP.cpx_add(_, CP.cpx_rcp(CP.cpx_sq(_))) : CP.Cpx}
      {==}

def encode_ea_mag(m: Nat, raw_z: CP.Cpx, +iter_k: Nat, c: CP.Cpx) -> {CP.cpx_mag(CP.encode_escape_attractor_cpx(1n+m, raw_z, iter_k, c)) == 1n+iter_k : Nat}:
  match raw_z c:
    case CP.Cpx{re, im, rl, il, ph, mg, ze} CP.Cpx{cre, cim, crl, cil, cph, cmg, cze}:
      {==}

def encode_ea_ze(m: Nat, raw_z: CP.Cpx, +iter_k: Nat, c: CP.Cpx) -> {CP.cpx_zoom_exp(CP.encode_escape_attractor_cpx(1n+m, raw_z, iter_k, c)) == CP.cpx_zoom_exp(c) : Nat}:
  match raw_z c:
    case CP.Cpx{re, im, rl, il, ph, mg, ze} CP.Cpx{cre, cim, crl, cil, cph, cmg, cze}:
      {==}

def Laws.architectural_singularity_and_minimal_laws(zoom_exp, cfg1, cfg2, m, steps, e, use_seed, seed_re, seed_im, iter_k, z0, c):
  +w = CP.eval_seeded_chain(steps, e, use_seed, seed_re, seed_im, c)
  (
    ((({==}, {==}), ({==}, ({==}, {==}))), ({==}, {==})),
    ((mandelbrot_unified(steps, z0, c), newton_unified(steps, z0, c)), ({==}, (encode_ea_mag(m, w, iter_k, c), encode_ea_ze(m, w, iter_k, c))))
  )

# =====================================================================
# 2. PROOF OF LAW 2: REAL-TIME FLUIDITY, NON-CRASH & ZERO-FLICKER
# =====================================================================

def ui_render_invariant(st: CP.UIState, x: Nat, y: Nat) -> {CP.render_ui_state(CP.ui_set_interacting(st, True{}), x, y) == CP.render_ui_state(CP.ui_set_interacting(st, False{}), x, y) : CP.PixelCert}:
  match st:
    case CP.UIState{e, pal, cam, ce, cc, inter}:
      match ce:
        case False{}:
          {==}
        case True{}:
          {==}

def Laws.realtime_fluidity_non_crash_and_bounded_wait_law(cfg1, cfg2, req_cpu_us, req_gpu_us, queued_frames, mode, ce, cc, ri, ns, rem, comp, tot, dd, new_depth, e, z, partial, prev, ui, x, y):
  h_wait = min_add_le(req_cpu_us, 400n, req_gpu_us, 7933n)
  h_nodrop = not_gt_add_const_left(450n, Nat.min(req_gpu_us, 7883n), 7883n, not_gt_min_r(req_gpu_us, 7883n))
  h_fence = min_le_r(queued_frames, 1n)
  (
    (({==}, {==}), (({==}, h_wait), (h_nodrop, (h_fence, {==})))),
    ((({==}, {==}), ({==}, {==})), (({==}, {==}), ({==}, ui_render_invariant(ui, x, y))))
  )

# =====================================================================
# 3. PROOF OF LAW 3: EXACT PRECISION ARITHMETIC & SCALE INVARIANCE
# =====================================================================

def prim_preserves_zoom(op: CP.Prim, z: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_prim(op, z)) == CP.cpx_zoom_exp(z) : Nat}:
  match op z:
    case CP.PSin{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PCos{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PTan{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PSec{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PSinh{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PCosh{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PTanh{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PExp{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PLn{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PAsin{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PAtan{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PGamma{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PLogGamma{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PBessel{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PZeta{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PZetaAC{} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}
    case CP.PPowN{n} CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}

def cpx_add_ze(a: CP.Cpx, b: CP.Cpx) -> {CP.cpx_zoom_exp(CP.cpx_add(a, b)) == CP.cpx_zoom_exp(a) : Nat}:
  match a b:
    case CP.Cpx{re1, im1, rl1, il1, ph1, mg1, ze1} CP.Cpx{re2, im2, rl2, il2, ph2, mg2, ze2}:
      {==}

def cpx_sub_ze(a: CP.Cpx, b: CP.Cpx) -> {CP.cpx_zoom_exp(CP.cpx_sub(a, b)) == CP.cpx_zoom_exp(a) : Nat}:
  match a b:
    case CP.Cpx{re1, im1, rl1, il1, ph1, mg1, ze1} CP.Cpx{re2, im2, rl2, il2, ph2, mg2, ze2}:
      {==}

def cpx_mul_ze(a: CP.Cpx, b: CP.Cpx) -> {CP.cpx_zoom_exp(CP.cpx_mul(a, b)) == CP.cpx_zoom_exp(a) : Nat}:
  match a b:
    case CP.Cpx{re1, im1, rl1, il1, ph1, mg1, ze1} CP.Cpx{re2, im2, rl2, il2, ph2, mg2, ze2}:
      {==}

def cpx_div_ze(a: CP.Cpx, b: CP.Cpx) -> {CP.cpx_zoom_exp(CP.cpx_div(a, b)) == CP.cpx_zoom_exp(a) : Nat}:
  match a b:
    case CP.Cpx{re1, im1, rl1, il1, ph1, mg1, ze1} CP.Cpx{re2, im2, rl2, il2, ph2, mg2, ze2}:
      {==}

def expr_preserves_zoom(e: CP.Expr, +z: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_expr(e, z)) == CP.cpx_zoom_exp(z) : Nat}:
  match e:
    case CP.EVar{}:
      {==}
    case CP.EConst{re, im}:
      {==}
    case CP.EPrim{+op, +arg}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.eval_prim(op, CP.eval_expr(arg, z))), CP.cpx_zoom_exp(CP.eval_expr(arg, z)), prim_preserves_zoom(op, CP.eval_expr(arg, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      expr_preserves_zoom(arg, z)
    case CP.EAdd{+lhs, +rhs}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_add(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))), CP.cpx_zoom_exp(CP.eval_expr(lhs, z)), cpx_add_ze(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      expr_preserves_zoom(lhs, z)
    case CP.ESub{+lhs, +rhs}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_sub(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))), CP.cpx_zoom_exp(CP.eval_expr(lhs, z)), cpx_sub_ze(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      expr_preserves_zoom(lhs, z)
    case CP.EMul{+lhs, +rhs}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_mul(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))), CP.cpx_zoom_exp(CP.eval_expr(lhs, z)), cpx_mul_ze(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      expr_preserves_zoom(lhs, z)
    case CP.EDiv{+lhs, +rhs}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_div(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))), CP.cpx_zoom_exp(CP.eval_expr(lhs, z)), cpx_div_ze(CP.eval_expr(lhs, z), CP.eval_expr(rhs, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      expr_preserves_zoom(lhs, z)

def full_chain_preserves_zoom(steps: Nat, +e: CP.Expr, +z: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_full_chain(steps, e, z)) == CP.cpx_zoom_exp(z) : Nat}:
  match steps:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.eval_expr(e, CP.eval_full_chain(p, e, z))), CP.cpx_zoom_exp(CP.eval_full_chain(p, e, z)), expr_preserves_zoom(e, CP.eval_full_chain(p, e, z))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      full_chain_preserves_zoom(p, e, z)

def cpx_sq_ze(z: CP.Cpx) -> {CP.cpx_zoom_exp(CP.cpx_sq(z)) == CP.cpx_zoom_exp(z) : Nat}:
  match z:
    case CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}

def mandelbrot_preserves_zoom(iters: Nat, +z: CP.Cpx, +c: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_mandelbrot(iters, z, c)) == CP.cpx_zoom_exp(z) : Nat}:
  match iters:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_add(CP.cpx_sq(CP.eval_mandelbrot(p, z, c)), c)), CP.cpx_zoom_exp(CP.cpx_sq(CP.eval_mandelbrot(p, z, c))), cpx_add_ze(CP.cpx_sq(CP.eval_mandelbrot(p, z, c)), c)) : {_ == CP.cpx_zoom_exp(z) : Nat}
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_sq(CP.eval_mandelbrot(p, z, c))), CP.cpx_zoom_exp(CP.eval_mandelbrot(p, z, c)), cpx_sq_ze(CP.eval_mandelbrot(p, z, c))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      mandelbrot_preserves_zoom(p, z, c)

def newton_preserves_zoom(iters: Nat, +z: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_newton(iters, z)) == CP.cpx_zoom_exp(z) : Nat}:
  match iters:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.cpx_add(CP.eval_newton(p, z), CP.cpx_rcp(CP.cpx_sq(CP.eval_newton(p, z))))), CP.cpx_zoom_exp(CP.eval_newton(p, z)), cpx_add_ze(CP.eval_newton(p, z), CP.cpx_rcp(CP.cpx_sq(CP.eval_newton(p, z))))) : {_ == CP.cpx_zoom_exp(z) : Nat}
      newton_preserves_zoom(p, z)

def fractal_preserves_zoom(fid: CP.FractalId, iters: Nat, +c: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_fractal(fid, iters, c)) == CP.cpx_zoom_exp(c) : Nat}:
  match fid:
    case CP.FMandelbrot{}:
      mandelbrot_preserves_zoom(iters, c, c)
    case CP.FNewton{}:
      newton_preserves_zoom(iters, c)

def shade_preserves_zoom(pal: CP.Palette, w: CP.Cpx) -> {CP.pixel_cert_zoom_exp(CP.shade_cpx(pal, w)) == CP.cpx_zoom_exp(w) : Nat}:
  match w:
    case CP.Cpx{re, im, rl, il, ph, mg, ze}:
      {==}

def sample_pixel_ze(cam: CP.Camera, +x: Nat, +y: Nat) -> {CP.cpx_zoom_exp(CP.sample_pixel(cam, x, y)) == CP.cam_zoom_exp(cam) : Nat}:
  match cam:
    case CP.Camera{cr, ci, px, py, ze}:
      {==}

def eval_mode_preserves_zoom(mode: CP.RenderMode, +z0: CP.Cpx) -> {CP.cpx_zoom_exp(CP.eval_mode(mode, z0)) == CP.cpx_zoom_exp(z0) : Nat}:
  match mode:
    case CP.ModeDomain{+e, +steps}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.eval_full_chain(steps, e, CP.eval_expr(e, z0))), CP.cpx_zoom_exp(CP.eval_expr(e, z0)), full_chain_preserves_zoom(steps, e, CP.eval_expr(e, z0))) : {_ == CP.cpx_zoom_exp(z0) : Nat}
      expr_preserves_zoom(e, z0)
    case CP.ModeFractal{+fid, +iters}:
      fractal_preserves_zoom(fid, iters, z0)

def render_pixel_preserves_zoom(+mode: CP.RenderMode, +pal: CP.Palette, +cam: CP.Camera, +x: Nat, +y: Nat) -> {CP.pixel_cert_zoom_exp(CP.render_pixel(mode, pal, cam, x, y)) == CP.cam_zoom_exp(cam) : Nat}:
  +z0 = CP.sample_pixel(cam, x, y)
  %Equal.sym(Nat, CP.pixel_cert_zoom_exp(CP.shade_cpx(pal, CP.eval_mode(mode, z0))), CP.cpx_zoom_exp(CP.eval_mode(mode, z0)), shade_preserves_zoom(pal, CP.eval_mode(mode, z0))) : {_ == CP.cam_zoom_exp(cam) : Nat}
  %Equal.sym(Nat, CP.cpx_zoom_exp(CP.eval_mode(mode, z0)), CP.cpx_zoom_exp(z0), eval_mode_preserves_zoom(mode, z0)) : {_ == CP.cam_zoom_exp(cam) : Nat}
  sample_pixel_ze(cam, x, y)

def distinct_x(cr: Nat, ci: Nat, +px: Nat, py: Nat, zoom_exp: Nat, +x: Nat, y: Nat) -> {CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(px, 1n+x), 1n+Nat.add(px, x), add_succ_r(px, x)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), _), Nat.is_eq(Nat.add(py, y), Nat.add(py, y))), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, 1n+x), Nat.add(py, y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(px, x), 1n+Nat.add(px, x)), False{}, neq_succ_self(Nat.add(px, x))) : {Bool.and(Bool.and(_, Nat.is_eq(Nat.add(py, y), Nat.add(py, y))), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, 1n+x), Nat.add(py, y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  {==}

def distinct_y(cr: Nat, ci: Nat, +px: Nat, +py: Nat, zoom_exp: Nat, +x: Nat, +y: Nat) -> {CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, 1n+y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(py, 1n+y), 1n+Nat.add(py, y), add_succ_r(py, y)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), Nat.is_eq(Nat.add(py, y), _)), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, x), Nat.add(py, 1n+y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(py, y), 1n+Nat.add(py, y)), False{}, neq_succ_self(Nat.add(py, y))) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), _), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, x), Nat.add(py, 1n+y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  %Equal.sym(Bool, Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), False{}), False{}, and_false_r(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)))) : {Bool.and(_, Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, x), Nat.add(py, 1n+y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  {==}

def distinct_diag(cr: Nat, ci: Nat, +px: Nat, py: Nat, zoom_exp: Nat, +x: Nat, y: Nat) -> {CP.cpx_eq(CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, 1n+y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(px, 1n+x), 1n+Nat.add(px, x), add_succ_r(px, x)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), _), Nat.is_eq(Nat.add(py, y), Nat.add(py, 1n+y))), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, 1n+x), Nat.add(py, 1n+y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(px, x), 1n+Nat.add(px, x)), False{}, neq_succ_self(Nat.add(px, x))) : {Bool.and(Bool.and(_, Nat.is_eq(Nat.add(py, y), Nat.add(py, 1n+y))), Bool.and(Bool.and(CP.sreal_eq_repr(CP.SReal{cr, 0n}, CP.SReal{cr, 0n}), CP.sreal_eq_repr(CP.SReal{ci, 0n}, CP.SReal{ci, 0n})), Bool.and(Nat.is_eq(zoom_exp, zoom_exp), Bool.and(Nat.is_eq(Nat.add(Nat.add(px, x), Nat.add(py, y)), Nat.add(Nat.add(px, 1n+x), Nat.add(py, 1n+y))), Nat.is_eq(Nat.add(cr, ci), Nat.add(cr, ci)))))) == False{} : Bool}
  {==}

def pan_x_rt(cr: Nat, ci: Nat, px: Nat, py: Nat, zoom_exp: Nat, delta: Nat, x: Nat, y: Nat) -> {CP.sample_pixel(CP.cam_unpan_x(CP.cam_pan_x(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx}:
  %Equal.sym(Nat, Nat.sub(Nat.add(delta, px), delta), px, add_sub_cancel(delta, px)) : {CP.sample_pixel(CP.Camera{cr, ci, _, py, zoom_exp}, x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx}
  {==}

def pan_y_rt(cr: Nat, ci: Nat, px: Nat, py: Nat, zoom_exp: Nat, delta: Nat, x: Nat, y: Nat) -> {CP.sample_pixel(CP.cam_unpan_y(CP.cam_pan_y(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx}:
  %Equal.sym(Nat, Nat.sub(Nat.add(delta, py), delta), py, add_sub_cancel(delta, py)) : {CP.sample_pixel(CP.Camera{cr, ci, px, _, zoom_exp}, x, y) == CP.sample_pixel(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.Cpx}
  {==}

def sneg_inv(x: CP.SReal) -> {CP.sneg(CP.sneg(x)) == x : CP.SReal}:
  match x:
    case CP.SReal{p, n}:
      {==}

def ssq_eq(x: CP.SReal) -> {CP.ssq(x) == CP.smul(x, x) : CP.SReal}:
  match x:
    case CP.SReal{p, n}:
      {==}

def cpx_conj_inv(z: CP.Cpx) -> {CP.cpx_conj(CP.cpx_conj(z)) == z : CP.Cpx}:
  match z:
    case CP.Cpx{re, +im, rl, il, ph, mg, ze}:
      %Equal.sym(CP.SReal, CP.sneg(CP.sneg(im)), im, sneg_inv(im)) : {CP.Cpx{re, _, rl, il, ph, mg, ze} == CP.Cpx{re, im, rl, il, ph, mg, ze} : CP.Cpx}
      {==}

def cpx_sq_eq(z: CP.Cpx) -> {CP.cpx_sq(z) == CP.cpx_mul(z, z) : CP.Cpx}:
  match z:
    case CP.Cpx{+re, +im, rl, il, ph, mg, ze}:
      %Equal.sym(CP.SReal, CP.ssq(re), CP.smul(re, re), ssq_eq(re)) : {CP.Cpx{CP.ssub(_, CP.ssq(im)), CP.sadd(CP.smul(re, im), CP.smul(im, re)), Nat.add(rl, rl), Nat.add(il, il), Nat.add(ph, ph), Nat.add(mg, mg), ze} == CP.Cpx{CP.ssub(CP.smul(re, re), CP.smul(im, im)), CP.sadd(CP.smul(re, im), CP.smul(im, re)), Nat.add(rl, rl), Nat.add(il, il), Nat.add(ph, ph), Nat.add(mg, mg), ze} : CP.Cpx}
      %Equal.sym(CP.SReal, CP.ssq(im), CP.smul(im, im), ssq_eq(im)) : {CP.Cpx{CP.ssub(CP.smul(re, re), _), CP.sadd(CP.smul(re, im), CP.smul(im, re)), Nat.add(rl, rl), Nat.add(il, il), Nat.add(ph, ph), Nat.add(mg, mg), ze} == CP.Cpx{CP.ssub(CP.smul(re, re), CP.smul(im, im)), CP.sadd(CP.smul(re, im), CP.smul(im, re)), Nat.add(rl, rl), Nat.add(il, il), Nat.add(ph, ph), Nat.add(mg, mg), ze} : CP.Cpx}
      {==}

def Laws.exact_precision_arithmetic_and_scale_invariance_law(a_hi, a_lo, b, p, prec, d, cr, ci, px, py, zoom_exp, delta, x, y, scenes, seed, mode, pal, steps, e, z, r, ca, cb):
  (
    (((lt_add_succ(b, p), {==}), lt_add_succ(a_hi, Nat.add(p, Nat.mul(4096n, 1n+p)))), (({==}, {==}), lt_add_succ(prec, d))),
    (
      (((ge_zero(Nat.mul(CP.extra_limbs(zoom_exp), 32n)), distinct_x(cr, ci, px, py, zoom_exp, x, y)), (distinct_y(cr, ci, px, py, zoom_exp, x, y), distinct_diag(cr, ci, px, py, zoom_exp, x, y))), ((pan_x_rt(cr, ci, px, py, zoom_exp, delta, x, y), pan_y_rt(cr, ci, px, py, zoom_exp, delta, x, y)), (full_chain_preserves_zoom(steps, e, z), render_pixel_preserves_zoom(mode, pal, CP.stress_walk_scenes(scenes, CP.Camera{cr, ci, px, py, zoom_exp}, seed), x, y)))),
      ((sneg_inv(r), ssq_eq(r)), ((cpx_conj_inv(ca), cpx_sq_eq(ca)), {==}))
    )
  )

# =====================================================================
# 4. PROOF OF LAW 4: UNIVERSAL VM, COMPOSITIONAL CHAINING & DOMINANCE
# =====================================================================

def compose_expr_sound(f: CP.Expr, +g: CP.Expr, +z: CP.Cpx) -> {CP.eval_expr(CP.compose_expr(f, g), z) == CP.eval_expr(f, CP.eval_expr(g, z)) : CP.Cpx}:
  match f:
    case CP.EVar{}:
      {==}
    case CP.EConst{+re, +im}:
      %Equal.sym(Nat, CP.cpx_zoom_exp(CP.eval_expr(g, z)), CP.cpx_zoom_exp(z), expr_preserves_zoom(g, z)) : {CP.make_const(re, im, CP.cpx_zoom_exp(z)) == CP.make_const(re, im, _) : CP.Cpx}
      {==}
    case CP.EPrim{+op, +arg}:
      %compose_expr_sound(arg, g, z) : {CP.eval_prim(op, CP.eval_expr(CP.compose_expr(arg, g), z)) == CP.eval_prim(op, _) : CP.Cpx}
      {==}
    case CP.EAdd{+lhs, +rhs}:
      %compose_expr_sound(lhs, g, z) : {CP.cpx_add(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_add(_, CP.eval_expr(rhs, CP.eval_expr(g, z))) : CP.Cpx}
      %compose_expr_sound(rhs, g, z) : {CP.cpx_add(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_add(CP.eval_expr(CP.compose_expr(lhs, g), z), _) : CP.Cpx}
      {==}
    case CP.ESub{+lhs, +rhs}:
      %compose_expr_sound(lhs, g, z) : {CP.cpx_sub(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_sub(_, CP.eval_expr(rhs, CP.eval_expr(g, z))) : CP.Cpx}
      %compose_expr_sound(rhs, g, z) : {CP.cpx_sub(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_sub(CP.eval_expr(CP.compose_expr(lhs, g), z), _) : CP.Cpx}
      {==}
    case CP.EMul{+lhs, +rhs}:
      %compose_expr_sound(lhs, g, z) : {CP.cpx_mul(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_mul(_, CP.eval_expr(rhs, CP.eval_expr(g, z))) : CP.Cpx}
      %compose_expr_sound(rhs, g, z) : {CP.cpx_mul(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_mul(CP.eval_expr(CP.compose_expr(lhs, g), z), _) : CP.Cpx}
      {==}
    case CP.EDiv{+lhs, +rhs}:
      %compose_expr_sound(lhs, g, z) : {CP.cpx_div(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_div(_, CP.eval_expr(rhs, CP.eval_expr(g, z))) : CP.Cpx}
      %compose_expr_sound(rhs, g, z) : {CP.cpx_div(CP.eval_expr(CP.compose_expr(lhs, g), z), CP.eval_expr(CP.compose_expr(rhs, g), z)) == CP.cpx_div(CP.eval_expr(CP.compose_expr(lhs, g), z), _) : CP.Cpx}
      {==}

def compile_uexpr_acc_sound(e: CP.UExpr, +cont: CP.BCProg, +st: CP.CpxStack, +z: CP.Cpx, +c: CP.Cpx) -> {CP.eval_bc(CP.compile_uexpr_acc(e, cont), st, z, c) == CP.eval_bc(cont, CP.SPush{CP.eval_uexpr(e, z, c), st}, z, c) : CP.CpxStack}:
  match e:
    case CP.UVarZ{}:
      {==}
    case CP.UVarC{}:
      {==}
    case CP.UConst{re, im}:
      {==}
    case CP.USq{+arg}:
      compile_uexpr_acc_sound(arg, CP.BCCons{CP.BCSq{}, cont}, st, z, c)
    case CP.URcp{+arg}:
      compile_uexpr_acc_sound(arg, CP.BCCons{CP.BCRcp{}, cont}, st, z, c)
    case CP.UPrim{+op, +arg}:
      compile_uexpr_acc_sound(arg, CP.BCCons{CP.BCPrim{op}, cont}, st, z, c)
    case CP.UAdd{+lhs, +rhs}:
      %Equal.sym(CP.CpxStack, CP.eval_bc(CP.compile_uexpr_acc(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCAdd{}, cont})), st, z, c), CP.eval_bc(CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCAdd{}, cont}), CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c), compile_uexpr_acc_sound(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCAdd{}, cont}), st, z, c)) : {_ == CP.eval_bc(cont, CP.SPush{CP.cpx_add(CP.eval_uexpr(lhs, z, c), CP.eval_uexpr(rhs, z, c)), st}, z, c) : CP.CpxStack}
      compile_uexpr_acc_sound(rhs, CP.BCCons{CP.BCAdd{}, cont}, CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c)
    case CP.USub{+lhs, +rhs}:
      %Equal.sym(CP.CpxStack, CP.eval_bc(CP.compile_uexpr_acc(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCSub{}, cont})), st, z, c), CP.eval_bc(CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCSub{}, cont}), CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c), compile_uexpr_acc_sound(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCSub{}, cont}), st, z, c)) : {_ == CP.eval_bc(cont, CP.SPush{CP.cpx_sub(CP.eval_uexpr(lhs, z, c), CP.eval_uexpr(rhs, z, c)), st}, z, c) : CP.CpxStack}
      compile_uexpr_acc_sound(rhs, CP.BCCons{CP.BCSub{}, cont}, CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c)
    case CP.UMul{+lhs, +rhs}:
      %Equal.sym(CP.CpxStack, CP.eval_bc(CP.compile_uexpr_acc(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCMul{}, cont})), st, z, c), CP.eval_bc(CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCMul{}, cont}), CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c), compile_uexpr_acc_sound(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCMul{}, cont}), st, z, c)) : {_ == CP.eval_bc(cont, CP.SPush{CP.cpx_mul(CP.eval_uexpr(lhs, z, c), CP.eval_uexpr(rhs, z, c)), st}, z, c) : CP.CpxStack}
      compile_uexpr_acc_sound(rhs, CP.BCCons{CP.BCMul{}, cont}, CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c)
    case CP.UDiv{+lhs, +rhs}:
      %Equal.sym(CP.CpxStack, CP.eval_bc(CP.compile_uexpr_acc(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCDiv{}, cont})), st, z, c), CP.eval_bc(CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCDiv{}, cont}), CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c), compile_uexpr_acc_sound(lhs, CP.compile_uexpr_acc(rhs, CP.BCCons{CP.BCDiv{}, cont}), st, z, c)) : {_ == CP.eval_bc(cont, CP.SPush{CP.cpx_div(CP.eval_uexpr(lhs, z, c), CP.eval_uexpr(rhs, z, c)), st}, z, c) : CP.CpxStack}
      compile_uexpr_acc_sound(rhs, CP.BCCons{CP.BCDiv{}, cont}, CP.SPush{CP.eval_uexpr(lhs, z, c), st}, z, c)

def stage_tape_compose_sound(a: CP.StageTape, +b: CP.StageTape, +z: CP.Cpx) -> {CP.eval_stage_tape(CP.compose_stage_tape(a, b), z) == CP.eval_stage_tape(b, CP.eval_stage_tape(a, z)) : CP.Cpx}:
  match a:
    case CP.TapeEnd{}:
      {==}
    case CP.TapeStep{st, rest}:
      stage_tape_compose_sound(rest, b, CP.eval_stage_desc(st, z))

def full_chain_unfold(steps: Nat, +e: CP.Expr, +z: CP.Cpx) -> {CP.eval_full_chain(steps, e, z) == CP.eval_expr(CP.unfold_full_chain(steps, e), z) : CP.Cpx}:
  match steps:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(CP.Cpx, CP.eval_expr(CP.compose_expr(e, CP.unfold_full_chain(p, e)), z), CP.eval_expr(e, CP.eval_expr(CP.unfold_full_chain(p, e), z)), compose_expr_sound(e, CP.unfold_full_chain(p, e), z)) : {CP.eval_expr(e, CP.eval_full_chain(p, e, z)) == _ : CP.Cpx}
      %full_chain_unfold(p, e, z) : {CP.eval_expr(e, CP.eval_full_chain(p, e, z)) == CP.eval_expr(e, _) : CP.Cpx}
      {==}

def eval_full_chain_add(a: Nat, +b: Nat, +e: CP.Expr, +z: CP.Cpx) -> {CP.eval_full_chain(a, e, CP.eval_full_chain(b, e, z)) == CP.eval_full_chain(Nat.add(a, b), e, z) : CP.Cpx}:
  match a:
    case 0n:
      {==}
    case 1n++p:
      %eval_full_chain_add(p, b, e, z) : {CP.eval_expr(e, CP.eval_full_chain(p, e, CP.eval_full_chain(b, e, z))) == CP.eval_expr(e, _) : CP.Cpx}
      {==}

def fbo_batches_sound(passes: Nat, +batch_size: Nat, +e: CP.Expr, +z: CP.Cpx) -> {CP.run_fbo_batches_full(passes, batch_size, e, z) == CP.eval_full_chain(Nat.mul(passes, batch_size), e, z) : CP.Cpx}:
  match passes:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(CP.Cpx, CP.run_fbo_batches_full(p, batch_size, e, z), CP.eval_full_chain(Nat.mul(p, batch_size), e, z), fbo_batches_sound(p, batch_size, e, z)) : {CP.eval_full_chain(batch_size, e, _) == CP.eval_full_chain(Nat.add(batch_size, Nat.mul(p, batch_size)), e, z) : CP.Cpx}
      eval_full_chain_add(batch_size, Nat.mul(p, batch_size), e, z)

def unary_chain_sound(steps: Nat, +op: CP.Prim, +base: CP.Expr, +z: CP.Cpx) -> {CP.eval_unary_chain(steps, op, CP.eval_expr(base, z)) == CP.eval_expr(CP.unfold_unary_chain(steps, op, base), z) : CP.Cpx}:
  match steps:
    case 0n:
      {==}
    case 1n++p:
      %unary_chain_sound(p, op, base, z) : {CP.eval_prim(op, CP.eval_unary_chain(p, op, CP.eval_expr(base, z))) == CP.eval_prim(op, _) : CP.Cpx}
      {==}

def fixed_point_orbit_eq(rem: Nat, +w: CP.Cpx) -> {CP.eval_fixed_point_orbit(rem, w) == w : CP.Cpx}:
  match rem:
    case 0n:
      {==}
    case 1n+r:
      fixed_point_orbit_eq(r, w)

def quadtree_pixels(depth: Nat, +mode: CP.RenderMode, +pal: CP.Palette, +cam: CP.Camera, +x0: Nat, +y0: Nat) -> {CP.image_pixels(CP.render_quadtree(depth, mode, pal, cam, x0, y0)) == CP.pow4(depth) : Nat}:
  match depth:
    case 0n:
      {==}
    case 1n++p:
      +step = Nat.pow(2n, p)
      +x1 = Nat.add(x0, step)
      +y1 = Nat.add(y0, step)
      +p0 = CP.image_pixels(CP.render_quadtree(p, mode, pal, cam, x0, y0))
      +p1 = CP.image_pixels(CP.render_quadtree(p, mode, pal, cam, x1, y0))
      +p2 = CP.image_pixels(CP.render_quadtree(p, mode, pal, cam, x0, y1))
      +p3 = CP.image_pixels(CP.render_quadtree(p, mode, pal, cam, x1, y1))
      %Equal.sym(Nat, p0, CP.pow4(p), quadtree_pixels(p, mode, pal, cam, x0, y0)) : {Nat.add(Nat.add(_, p1), Nat.add(p2, p3)) == CP.quad_sum(CP.pow4(p)) : Nat}
      %Equal.sym(Nat, p1, CP.pow4(p), quadtree_pixels(p, mode, pal, cam, x1, y0)) : {Nat.add(Nat.add(CP.pow4(p), _), Nat.add(p2, p3)) == CP.quad_sum(CP.pow4(p)) : Nat}
      %Equal.sym(Nat, p2, CP.pow4(p), quadtree_pixels(p, mode, pal, cam, x0, y1)) : {Nat.add(Nat.add(CP.pow4(p), CP.pow4(p)), Nat.add(_, p3)) == CP.quad_sum(CP.pow4(p)) : Nat}
      %Equal.sym(Nat, p3, CP.pow4(p), quadtree_pixels(p, mode, pal, cam, x1, y1)) : {Nat.add(Nat.add(CP.pow4(p), CP.pow4(p)), Nat.add(CP.pow4(p), _)) == CP.quad_sum(CP.pow4(p)) : Nat}
      {==}

def prim_speedup(op: CP.Prim, +zoom_exp: Nat) -> {Nat.is_lt(CP.prim_cost_opt(op, zoom_exp), CP.prim_cost_naive(op, zoom_exp)) == True{} : Bool}:
  match op:
    case CP.PSin{}:
      lt_add_succ(CP.prim_cost_opt(CP.PSin{}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))
    case CP.PCos{}:
      lt_add_succ(CP.prim_cost_opt(CP.PCos{}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))
    case CP.PTan{}:
      lt_add_succ(CP.prim_cost_opt(CP.PTan{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PSec{}:
      lt_add_succ(CP.prim_cost_opt(CP.PSec{}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))
    case CP.PSinh{}:
      lt_add_succ(CP.prim_cost_opt(CP.PSinh{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PCosh{}:
      lt_add_succ(CP.prim_cost_opt(CP.PCosh{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PTanh{}:
      lt_add_succ(CP.prim_cost_opt(CP.PTanh{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PExp{}:
      lt_add_succ(CP.prim_cost_opt(CP.PExp{}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))
    case CP.PLn{}:
      lt_add_succ(CP.prim_cost_opt(CP.PLn{}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))
    case CP.PAsin{}:
      lt_add_succ(CP.prim_cost_opt(CP.PAsin{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PAtan{}:
      lt_add_succ(CP.prim_cost_opt(CP.PAtan{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(1n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PGamma{}:
      lt_add_succ(CP.prim_cost_opt(CP.PGamma{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(3n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PLogGamma{}:
      lt_add_succ(CP.prim_cost_opt(CP.PLogGamma{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(3n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PBessel{}:
      lt_add_succ(CP.prim_cost_opt(CP.PBessel{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(3n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PZeta{}:
      lt_add_succ(CP.prim_cost_opt(CP.PZeta{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(3n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PZetaAC{}:
      lt_add_succ(CP.prim_cost_opt(CP.PZetaAC{}, zoom_exp), Nat.add(11n+CP.extra_limbs(zoom_exp), Nat.mul(4n, CP.limbs_for_zoom(zoom_exp))))
    case CP.PPowN{n}:
      lt_add_succ(CP.prim_cost_opt(CP.PPowN{n}, zoom_exp), 11n+CP.extra_limbs(zoom_exp))

def Laws.universal_vm_composition_and_rendering_dominance_law(ue, st, z, c, ta, tb, f, g, passes, batch_size, steps, op, e, depth, mode, pal, cam, x0, y0, ssaa_tier, zoom_exp):
  +l = CP.limbs_for_zoom(zoom_exp)
  +ex = CP.extra_limbs(zoom_exp)
  (
    (
      ((compile_uexpr_acc_sound(ue, CP.BCEnd{}, st, z, c), stage_tape_compose_sound(ta, tb, z)), compose_expr_sound(f, g, z)),
      ((full_chain_unfold(steps, e, z), fbo_batches_sound(passes, batch_size, e, z)), (unary_chain_sound(steps, op, e, z), fixed_point_orbit_eq(steps, z)))
    ),
    (
      ((quadtree_pixels(depth, mode, pal, cam, x0, y0), {==}), ({==}, lt_add_succ(CP.cr_differential_ssaa_display_cost(l), Nat.add(11n+ex, Nat.mul(5n, l))))),
      (((prim_speedup(op, zoom_exp), le_add_right(CP.expr_cost_opt(e, zoom_exp), CP.expr_cost_savings(e, zoom_exp))), lt_add_succ(CP.pipeline_v2_cost(steps, e, zoom_exp), Nat.add(11n+ex, Nat.add(CP.full_chain_cost_savings(steps, e, zoom_exp), Nat.mul(73n, l))))), ((lt_add_succ(CP.fused_cpx_mul_word_cost(l), Nat.add(11n+ex, Nat.mul(2n, l))), lt_add_succ(CP.fused_sos_word_cost(l), Nat.add(11n+ex, Nat.mul(2n, l)))), (lt_add_succ(CP.div_graded_word_cost(l), Nat.add(11n+ex, Nat.mul(24n, l))), lt_add_succ(CP.shade_domain_fast_cost(l), Nat.add(11n+ex, Nat.mul(49n, l))))))
    )
  )
