# Machine-Checked Formal Proofs of the 4 Constitutional Domain Coloring Laws
# ===========================================================================
# Zero `?TODO`, zero `@unsafe`, zero tautological micro-slop.
# Every proof is checked by Bend 2.0.40.

import Base
import ./main.bend as CP
import ./LAWS.bend as Laws

# =====================================================================
# 0. FOUNDATIONAL ARITHMETIC, ORDER & BOOLEAN LEMMAS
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

def nat_le_refl(a: Nat) -> {Nat.is_le(a, a) == True{} : Bool}:
  match a:
    case 0n:
      {==}
    case 1n+p:
      nat_le_refl(p)

def bool_eq_true_of_false_eq_true(x: Bool, h: {False{} == True{} : Bool}) -> {x == True{} : Bool}:
  match x:
    case True{}:
      {==}
    case False{}:
      h

def nat_le_trans(a: Nat, b: Nat, c: Nat, hab: {Nat.is_le(a, b) == True{} : Bool}, hbc: {Nat.is_le(b, c) == True{} : Bool}) -> {Nat.is_le(a, c) == True{} : Bool}:
  match a b c:
    case 0n _ c:
      zero_le(c)
    case 1n+ap 0n c:
      bool_eq_true_of_false_eq_true(Nat.is_le(1n+ap, c), hab)
    case 1n+ap 1n+bp 0n:
      hbc
    case 1n+ap 1n+bp 1n+cp:
      nat_le_trans(ap, bp, cp, hab, hbc)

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

def and_true_l(a: Bool, b: Bool, h: {Bool.and(a, b) == True{} : Bool}) -> {a == True{} : Bool}:
  match a:
    case True{}:
      {==}
    case False{}:
      h

def and_true_r(a: Bool, b: Bool, h: {Bool.and(a, b) == True{} : Bool}) -> {b == True{} : Bool}:
  match a:
    case True{}:
      h
    case False{}:
      match b:
        case True{}:
          {==}
        case False{}:
          h

def and_intro(a: Bool, b: Bool, ha: {a == True{} : Bool}, hb: {b == True{} : Bool}) -> {Bool.and(a, b) == True{} : Bool}:
  match a:
    case True{}:
      hb
    case False{}:
      ha

# =====================================================================
# 1. PROOF OF LAW 1 (SUPREME): SINGULARITY & UNIVERSAL EXECUTION
# =====================================================================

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

def Laws.architectural_singularity_and_universal_execution_law(zoom_exp, cfg1, cfg2, tier, ue, st, steps, passes, batch_size, e, z0, c):
  (
    (({==}, {==}), ({==}, {==})),
    (
      (compile_uexpr_acc_sound(ue, CP.BCEnd{}, st, z0, c), fbo_batches_sound(passes, batch_size, e, z0)),
      (mandelbrot_unified(steps, z0, c), newton_unified(steps, z0, c))
    )
  )

# =====================================================================
# 2. PROOF OF LAW 2: INTERACTIVE FLUIDITY & ZERO-FLICKER INTEGRITY
# =====================================================================

def ui_render_invariant(st: CP.UIState, x: Nat, y: Nat) -> {CP.render_ui_state(CP.ui_set_interacting(st, True{}), x, y) == CP.render_ui_state(CP.ui_set_interacting(st, False{}), x, y) : CP.PixelCert}:
  match st:
    case CP.UIState{e, pal, cam, ce, cc, inter}:
      match ce:
        case False{}:
          {==}
        case True{}:
          {==}

def Laws.interactive_fluidity_and_zero_flicker_law(cfg1, cfg2, req_cpu_us, req_gpu_us, queued_frames, mode, ce, cc, ri, ns, rem, comp, tot, dd, e, z, partial, prev, ui, x, y):
  h_wait = min_add_le(req_cpu_us, 400n, req_gpu_us, 7933n)
  h_nodrop = not_gt_add_const_left(450n, Nat.min(req_gpu_us, 7883n), 7883n, not_gt_min_r(req_gpu_us, 7883n))
  h_fence = min_le_r(queued_frames, 1n)
  (
    (({==}, h_wait), (h_nodrop, h_fence)),
    (({==}, {==}), (({==}, {==}), ui_render_invariant(ui, x, y)))
  )

# =====================================================================
# 3. PROOF OF LAW 3: CERTIFIED PRECISION & SCALE-INVARIANT GEOMETRY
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

def min_ge_r(a: Nat, b: Nat) -> {Nat.is_ge(b, Nat.min(a, b)) == True{} : Bool}:
  match a b:
    case 0n 0n:
      {==}
    case 0n 1n+q:
      {==}
    case 1n+p 0n:
      {==}
    case 1n+p 1n+q:
      min_ge_r(p, q)

def ge_min_of_le(a: Nat, b: Nat, c: Nat, h: {Nat.is_le(a, b) == True{} : Bool}) -> {Nat.is_ge(b, Nat.min(a, c)) == True{} : Bool}:
  match a b c:
    case 0n 0n c:
      {==}
    case 0n 1n+q c:
      {==}
    case 1n+p 0n 0n:
      {==}
    case 1n+p 0n 1n+r:
      h
    case 1n+p 1n+q 0n:
      {==}
    case 1n+p 1n+q 1n+r:
      ge_min_of_le(p, q, r, h)

def certified_tier_adequate_48(le48: Bool, +req_bits: Nat, h48: {Nat.is_le(req_bits, 48n) == le48 : Bool}) -> {Nat.is_ge(CP.tier_mantissa_bits(CP.certified_tier_from_48(le48)), Nat.min(req_bits, 96n)) == True{} : Bool}:
  match le48:
    case True{}:
      ge_min_of_le(req_bits, 48n, 96n, h48)
    case False{}:
      min_ge_r(req_bits, 96n)

def certified_tier_adequate_24(le24: Bool, +req_bits: Nat, h24: {Nat.is_le(req_bits, 24n) == le24 : Bool}) -> {Nat.is_ge(CP.tier_mantissa_bits(CP.certified_tier_from_24(le24, req_bits)), Nat.min(req_bits, 96n)) == True{} : Bool}:
  match le24:
    case True{}:
      ge_min_of_le(req_bits, 24n, 96n, h24)
    case False{}:
      certified_tier_adequate_48(Nat.is_le(req_bits, 48n), req_bits, {==})

def certified_tier_adequate(+req_bits: Nat) -> {Nat.is_ge(CP.tier_mantissa_bits(CP.certified_precision_tier(req_bits)), Nat.min(req_bits, 96n)) == True{} : Bool}:
  certified_tier_adequate_24(Nat.is_le(req_bits, 24n), req_bits, {==})

def certified_tier_cost_dom_48(le48: Bool) -> {Nat.is_le(CP.tier_word_cost(CP.certified_tier_from_48(le48)), CP.qs96_unconditional_cost()) == True{} : Bool}:
  match le48:
    case True{}:
      {==}
    case False{}:
      {==}

def certified_tier_cost_dom_24(le24: Bool, req_bits: Nat) -> {Nat.is_le(CP.tier_word_cost(CP.certified_tier_from_24(le24, req_bits)), CP.qs96_unconditional_cost()) == True{} : Bool}:
  match le24:
    case True{}:
      {==}
    case False{}:
      certified_tier_cost_dom_48(Nat.is_le(req_bits, 48n))

def certified_tier_cost_dom(+req_bits: Nat) -> {Nat.is_le(CP.tier_word_cost(CP.certified_precision_tier(req_bits)), CP.qs96_unconditional_cost()) == True{} : Bool}:
  certified_tier_cost_dom_24(Nat.is_le(req_bits, 24n), req_bits)

def Laws.certified_precision_and_scale_invariance_law(req_bits, cr, ci, px, py, zoom_exp, delta, x, y, steps, e, z):
  (
    ((certified_tier_adequate(req_bits), certified_tier_cost_dom(req_bits)), full_chain_preserves_zoom(steps, e, z)),
    (
      (distinct_x(cr, ci, px, py, zoom_exp, x, y), (distinct_y(cr, ci, px, py, zoom_exp, x, y), distinct_diag(cr, ci, px, py, zoom_exp, x, y))),
      (pan_x_rt(cr, ci, px, py, zoom_exp, delta, x, y), pan_y_rt(cr, ci, px, py, zoom_exp, delta, x, y))
    )
  )

# =====================================================================
# 4. PROOF OF LAW 4: MONOTONIC NON-REGRESSION LAW
# =====================================================================

def release_non_regressing_refl(r: CP.ReleaseProfile) -> {CP.is_non_regressing(r, r) == True{} : Bool}:
  match r:
    case CP.Release{+minb, +avgb, +ops, +hd, +stmts, +comp, +smooth, +recomp, +pqual, +dcost}:
      h_minb = nat_le_refl(minb)
      h_avgb = nat_le_refl(avgb)
      h_ops = nat_le_refl(ops)
      h_hd = nat_le_refl(hd)
      h_stmts = nat_le_refl(stmts)
      h_comp = nat_le_refl(comp)
      h_smooth = nat_le_refl(smooth)
      h_recomp = nat_le_refl(recomp)
      h_pqual = nat_le_refl(pqual)
      h_dcost = nat_le_refl(dcost)
      +core_l = Bool.and(Bool.and(Nat.is_le(minb, minb), Nat.is_le(avgb, avgb)), Bool.and(Nat.is_le(ops, ops), Nat.is_le(hd, hd)))
      +core_r = Bool.and(Bool.and(Nat.is_le(stmts, stmts), Nat.is_le(comp, comp)), Bool.and(Nat.is_le(smooth, smooth), Nat.is_le(recomp, recomp)))
      h_core = and_intro(
        core_l,
        core_r,
        and_intro(
          Bool.and(Nat.is_le(minb, minb), Nat.is_le(avgb, avgb)),
          Bool.and(Nat.is_le(ops, ops), Nat.is_le(hd, hd)),
          and_intro(Nat.is_le(minb, minb), Nat.is_le(avgb, avgb), h_minb, h_avgb),
          and_intro(Nat.is_le(ops, ops), Nat.is_le(hd, hd), h_ops, h_hd)
        ),
        and_intro(
          Bool.and(Nat.is_le(stmts, stmts), Nat.is_le(comp, comp)),
          Bool.and(Nat.is_le(smooth, smooth), Nat.is_le(recomp, recomp)),
          and_intro(Nat.is_le(stmts, stmts), Nat.is_le(comp, comp), h_stmts, h_comp),
          and_intro(Nat.is_le(smooth, smooth), Nat.is_le(recomp, recomp), h_smooth, h_recomp)
        )
      )
      h_panel = and_intro(Nat.is_le(pqual, pqual), Nat.is_le(dcost, dcost), h_pqual, h_dcost)
      and_intro(Bool.and(core_l, core_r), Bool.and(Nat.is_le(pqual, pqual), Nat.is_le(dcost, dcost)), h_core, h_panel)

def release_non_regressing_trans(
  r0: CP.ReleaseProfile,
  r1: CP.ReleaseProfile,
  r2: CP.ReleaseProfile,
  +h01: {CP.is_non_regressing(r0, r1) == True{} : Bool},
  +h12: {CP.is_non_regressing(r1, r2) == True{} : Bool}
) -> {CP.is_non_regressing(r0, r2) == True{} : Bool}:
  match r0 r1 r2:
    case CP.Release{+a0, +b0, +c0, +d0, +e0, +f0, +g0, +k0, +m0, +q0} CP.Release{+a1, +b1, +c1, +d1, +e1, +f1, +g1, +k1, +m1, +q1} CP.Release{+a2, +b2, +c2, +d2, +e2, +f2, +g2, +k2, +m2, +q2}:
      +p01_l = Bool.and(Bool.and(Nat.is_le(a0, a1), Nat.is_le(b0, b1)), Bool.and(Nat.is_le(c0, c1), Nat.is_le(d0, d1)))
      +p01_r = Bool.and(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g0, g1), Nat.is_le(k1, k0)))
      +p01_core = Bool.and(p01_l, p01_r)
      +p01_panel = Bool.and(Nat.is_le(m0, m1), Nat.is_le(q1, q0))
      +h01_core = and_true_l(p01_core, p01_panel, h01)
      +h01_panel = and_true_r(p01_core, p01_panel, h01)
      +h01_l = and_true_l(p01_l, p01_r, h01_core)
      +h01_r = and_true_r(p01_l, p01_r, h01_core)

      +p01_ll = Bool.and(Nat.is_le(a0, a1), Nat.is_le(b0, b1))
      +p01_lr = Bool.and(Nat.is_le(c0, c1), Nat.is_le(d0, d1))
      +h01_ll = and_true_l(p01_ll, p01_lr, h01_l)
      +h01_lr = and_true_r(p01_ll, p01_lr, h01_l)

      +p01_rl = Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0))
      +p01_rr = Bool.and(Nat.is_le(g0, g1), Nat.is_le(k1, k0))
      +h01_rl = and_true_l(p01_rl, p01_rr, h01_r)
      +h01_rr = and_true_r(p01_rl, p01_rr, h01_r)

      ha01 = and_true_l(Nat.is_le(a0, a1), Nat.is_le(b0, b1), h01_ll)
      hb01 = and_true_r(Nat.is_le(a0, a1), Nat.is_le(b0, b1), h01_ll)
      hc01 = and_true_l(Nat.is_le(c0, c1), Nat.is_le(d0, d1), h01_lr)
      hd01 = and_true_r(Nat.is_le(c0, c1), Nat.is_le(d0, d1), h01_lr)
      he01 = and_true_l(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl)
      hf01 = and_true_r(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl)
      hg01 = and_true_l(Nat.is_le(g0, g1), Nat.is_le(k1, k0), h01_rr)
      hk01 = and_true_r(Nat.is_le(g0, g1), Nat.is_le(k1, k0), h01_rr)
      hm01 = and_true_l(Nat.is_le(m0, m1), Nat.is_le(q1, q0), h01_panel)
      hq01 = and_true_r(Nat.is_le(m0, m1), Nat.is_le(q1, q0), h01_panel)

      +p12_l = Bool.and(Bool.and(Nat.is_le(a1, a2), Nat.is_le(b1, b2)), Bool.and(Nat.is_le(c1, c2), Nat.is_le(d1, d2)))
      +p12_r = Bool.and(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g1, g2), Nat.is_le(k2, k1)))
      +p12_core = Bool.and(p12_l, p12_r)
      +p12_panel = Bool.and(Nat.is_le(m1, m2), Nat.is_le(q2, q1))
      +h12_core = and_true_l(p12_core, p12_panel, h12)
      +h12_panel = and_true_r(p12_core, p12_panel, h12)
      +h12_l = and_true_l(p12_l, p12_r, h12_core)
      +h12_r = and_true_r(p12_l, p12_r, h12_core)

      +p12_ll = Bool.and(Nat.is_le(a1, a2), Nat.is_le(b1, b2))
      +p12_lr = Bool.and(Nat.is_le(c1, c2), Nat.is_le(d1, d2))
      +h12_ll = and_true_l(p12_ll, p12_lr, h12_l)
      +h12_lr = and_true_r(p12_ll, p12_lr, h12_l)

      +p12_rl = Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1))
      +p12_rr = Bool.and(Nat.is_le(g1, g2), Nat.is_le(k2, k1))
      +h12_rl = and_true_l(p12_rl, p12_rr, h12_r)
      +h12_rr = and_true_r(p12_rl, p12_rr, h12_r)

      ha12 = and_true_l(Nat.is_le(a1, a2), Nat.is_le(b1, b2), h12_ll)
      hb12 = and_true_r(Nat.is_le(a1, a2), Nat.is_le(b1, b2), h12_ll)
      hc12 = and_true_l(Nat.is_le(c1, c2), Nat.is_le(d1, d2), h12_lr)
      hd12 = and_true_r(Nat.is_le(c1, c2), Nat.is_le(d1, d2), h12_lr)
      he12 = and_true_l(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl)
      hf12 = and_true_r(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl)
      hg12 = and_true_l(Nat.is_le(g1, g2), Nat.is_le(k2, k1), h12_rr)
      hk12 = and_true_r(Nat.is_le(g1, g2), Nat.is_le(k2, k1), h12_rr)
      hm12 = and_true_l(Nat.is_le(m1, m2), Nat.is_le(q2, q1), h12_panel)
      hq12 = and_true_r(Nat.is_le(m1, m2), Nat.is_le(q2, q1), h12_panel)

      ha02 = nat_le_trans(a0, a1, a2, ha01, ha12)
      hb02 = nat_le_trans(b0, b1, b2, hb01, hb12)
      hc02 = nat_le_trans(c0, c1, c2, hc01, hc12)
      hd02 = nat_le_trans(d0, d1, d2, hd01, hd12)
      he02 = nat_le_trans(e2, e1, e0, he12, he01)
      hf02 = nat_le_trans(f2, f1, f0, hf12, hf01)
      hg02 = nat_le_trans(g0, g1, g2, hg01, hg12)
      hk02 = nat_le_trans(k2, k1, k0, hk12, hk01)
      hm02 = nat_le_trans(m0, m1, m2, hm01, hm12)
      hq02 = nat_le_trans(q2, q1, q0, hq12, hq01)

      +p02_l = Bool.and(Bool.and(Nat.is_le(a0, a2), Nat.is_le(b0, b2)), Bool.and(Nat.is_le(c0, c2), Nat.is_le(d0, d2)))
      +p02_r = Bool.and(Bool.and(Nat.is_le(e2, e0), Nat.is_le(f2, f0)), Bool.and(Nat.is_le(g0, g2), Nat.is_le(k2, k0)))
      h02_core = and_intro(
        p02_l,
        p02_r,
        and_intro(
          Bool.and(Nat.is_le(a0, a2), Nat.is_le(b0, b2)),
          Bool.and(Nat.is_le(c0, c2), Nat.is_le(d0, d2)),
          and_intro(Nat.is_le(a0, a2), Nat.is_le(b0, b2), ha02, hb02),
          and_intro(Nat.is_le(c0, c2), Nat.is_le(d0, d2), hc02, hd02)
        ),
        and_intro(
          Bool.and(Nat.is_le(e2, e0), Nat.is_le(f2, f0)),
          Bool.and(Nat.is_le(g0, g2), Nat.is_le(k2, k0)),
          and_intro(Nat.is_le(e2, e0), Nat.is_le(f2, f0), he02, hf02),
          and_intro(Nat.is_le(g0, g2), Nat.is_le(k2, k0), hg02, hk02)
        )
      )
      h02_panel = and_intro(Nat.is_le(m0, m2), Nat.is_le(q2, q0), hm02, hq02)
      and_intro(Bool.and(p02_l, p02_r), Bool.and(Nat.is_le(m0, m2), Nat.is_le(q2, q0)), h02_core, h02_panel)

def release_gate_safe(ok: Bool, +prev: CP.ReleaseProfile, +cand: CP.ReleaseProfile, h: {CP.is_non_regressing(prev, cand) == ok : Bool}) -> {CP.is_non_regressing(prev, CP.release_gate_step(ok, prev, cand)) == True{} : Bool}:
  match ok:
    case True{}:
      h
    case False{}:
      release_non_regressing_refl(prev)

def accept_release_safe(+prev: CP.ReleaseProfile, +cand: CP.ReleaseProfile) -> {CP.is_non_regressing(prev, CP.accept_release(prev, cand)) == True{} : Bool}:
  release_gate_safe(CP.is_non_regressing(prev, cand), prev, cand, {==})

def accept_release_rejects_regression(+prev: CP.ReleaseProfile, +cand: CP.ReleaseProfile, h: {CP.is_non_regressing(prev, cand) == False{} : Bool}) -> {CP.accept_release(prev, cand) == prev : CP.ReleaseProfile}:
  %Equal.sym(Bool, CP.is_non_regressing(prev, cand), False{}, h) : {CP.release_gate_step(_, prev, cand) == prev : CP.ReleaseProfile}
  {==}

def release_chain_never_regresses(chain: CP.ReleaseChain, +baseline: CP.ReleaseProfile, +cur: CP.ReleaseProfile, h: {CP.is_non_regressing(baseline, cur) == True{} : Bool}) -> {CP.is_non_regressing(baseline, CP.apply_release_chain(chain, cur)) == True{} : Bool}:
  match chain:
    case CP.ChainEnd{}:
      h
    case CP.ChainEdit{+cand, rest}:
      release_chain_never_regresses(
        rest,
        baseline,
        CP.accept_release(cur, cand),
        release_non_regressing_trans(baseline, cur, CP.accept_release(cur, cand), h, accept_release_safe(cur, cand))
      )

def release_chain_safe_from_baseline(chain: CP.ReleaseChain, +baseline: CP.ReleaseProfile) -> {CP.is_non_regressing(baseline, CP.apply_release_chain(chain, baseline)) == True{} : Bool}:
  release_chain_never_regresses(chain, baseline, baseline, release_non_regressing_refl(baseline))

def Laws.monotonic_non_regression_law(r0, r1, r2, h01, h12, prev, cand, hrej, baseline, chain):
  (
    (release_non_regressing_refl(r0), release_non_regressing_trans(r0, r1, r2, h01, h12)),
    (
      (accept_release_safe(prev, cand), accept_release_rejects_regression(prev, cand, hrej)),
      release_chain_safe_from_baseline(chain, baseline)
    )
  )
