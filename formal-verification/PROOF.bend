# Machine-Checked Formal Proofs of the 4 Project-Wide Constitutional Laws
# =======================================================================
# Zero `?TODO`, zero `@unsafe`, zero toy arithmetic, zero constant stubs.
# Every theorem is checked by Bend 2.0.41.
# =======================================================================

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

def nat_le_succ(x: Nat) -> {Nat.is_le(x, 1n+x) == True{} : Bool}:
  match x:
    case 0n:
      {==}
    case 1n+xp:
      nat_le_succ(xp)

def nat_le_add_l(k: Nat, +x: Nat) -> {Nat.is_le(x, 1n+Nat.add(k, x)) == True{} : Bool}:
  match k:
    case 0n:
      nat_le_succ(x)
    case 1n++kp:
      nat_le_trans(x, 1n+Nat.add(kp, x), 1n+1n+Nat.add(kp, x), nat_le_add_l(kp, x), nat_le_succ(1n+Nat.add(kp, x)))

def nat_add_le_compat(a: Nat, b: Nat, +c: Nat, +d: Nat, hab: {Nat.is_le(a, b) == True{} : Bool}, hcd: {Nat.is_le(c, d) == True{} : Bool}) -> {Nat.is_le(Nat.add(a, c), Nat.add(b, d)) == True{} : Bool}:
  match a b:
    case 0n 0n:
      hcd
    case 0n 1n++bp:
      nat_le_trans(c, d, 1n+Nat.add(bp, d), hcd, nat_le_add_l(bp, d))
    case 1n+ap 0n:
      bool_eq_true_of_false_eq_true(Nat.is_le(1n+Nat.add(ap, c), d), hab)
    case 1n+ap 1n+bp:
      nat_add_le_compat(ap, bp, c, d, hab, hcd)

def nat_mul_le_r(k: Nat, +a: Nat, +b: Nat, +hab: {Nat.is_le(a, b) == True{} : Bool}) -> {Nat.is_le(Nat.mul(k, a), Nat.mul(k, b)) == True{} : Bool}:
  match k:
    case 0n:
      {==}
    case 1n++kp:
      nat_add_le_compat(a, b, Nat.mul(kp, a), Nat.mul(kp, b), hab, nat_mul_le_r(kp, a, b, hab))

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

def seq_append_assoc(-A: Data, xs: CP.Seq<A>, +ys: CP.Seq<A>, +zs: CP.Seq<A>) -> {CP.seq_append(A, CP.seq_append(A, xs, ys), zs) == CP.seq_append(A, xs, CP.seq_append(A, ys, zs)) : CP.Seq<A>}:
  match xs:
    case CP.SeqNil{}:
      {==}
    case CP.SeqCons{+hd, +tl}:
      %seq_append_assoc(A, tl, ys, zs) : {CP.SeqCons{hd, CP.seq_append(A, CP.seq_append(A, tl, ys), zs)} == CP.SeqCons{hd, _} : CP.Seq<A>}
      {==}

# =====================================================================
# 1. PROOF OF LAW 1 (SUPREME): SINGULARITY & COMPOSITIONAL SEMANTICS
# =====================================================================

def mode_zero_fallbacks(m: CP.AppMode) -> {CP.mode_fallback_count(m) == 0n : Nat}:
  match m:
    case CP.ModeDC{}: {==}
    case CP.ModeContour2D{}: {==}
    case CP.ModeRiemann3D{}: {==}
    case CP.ModeRealPlots{}: {==}
    case CP.ModeManifolds3D{}: {==}
    case CP.ModeImageWarp{}: {==}
    case CP.ModeVectorField{}: {==}
    case CP.ModeParticles{}: {==}
    case CP.ModeStreamlines{}: {==}
    case CP.ModeCurves{}: {==}
    case CP.ModeAnalysis{}: {==}
    case CP.ModeSignal{}: {==}

def mode_zero_recompiles(m: CP.AppMode) -> {CP.mode_edit_recompiles(m) == 0n : Nat}:
  match m:
    case CP.ModeDC{}: {==}
    case CP.ModeContour2D{}: {==}
    case CP.ModeRiemann3D{}: {==}
    case CP.ModeRealPlots{}: {==}
    case CP.ModeManifolds3D{}: {==}
    case CP.ModeImageWarp{}: {==}
    case CP.ModeVectorField{}: {==}
    case CP.ModeParticles{}: {==}
    case CP.ModeStreamlines{}: {==}
    case CP.ModeCurves{}: {==}
    case CP.ModeAnalysis{}: {==}
    case CP.ModeSignal{}: {==}

def compile_ir_acc_sound(
  ir: CP.CanonIR,
  +cont: CP.BCProg,
  +st: CP.ValStack
) -> {CP.eval_bc(CP.compile_ir_acc(ir, cont), st) == CP.eval_bc(cont, CP.SPush{CP.eval_ir(ir), st}) : CP.ValStack}:
  match ir:
    case CP.IRVarZ{}:
      {==}
    case CP.IRVarC{}:
      {==}
    case CP.IRVarX{}:
      {==}
    case CP.IRVarY{}:
      {==}
    case CP.IRSeqSlot{slot}:
      {==}
    case CP.IRConst{cid}:
      {==}
    case CP.IRUn{+op, +arg}:
      compile_ir_acc_sound(arg, CP.BCCons{CP.BCUn{op}, cont}, st)
    case CP.IRBin{+op, +lhs, +rhs}:
      +c_rhs = CP.compile_ir_acc(rhs, CP.BCCons{CP.BCBin{op}, cont})
      +v_lhs = CP.eval_ir(lhs)
      +v_rhs = CP.eval_ir(rhs)
      %Equal.sym(
        CP.ValStack,
        CP.eval_bc(CP.compile_ir_acc(lhs, c_rhs), st),
        CP.eval_bc(c_rhs, CP.SPush{v_lhs, st}),
        compile_ir_acc_sound(lhs, c_rhs, st)
      ) : {_ == CP.eval_bc(cont, CP.SPush{CP.SBin{op, v_lhs, v_rhs}, st}) : CP.ValStack}
      compile_ir_acc_sound(rhs, CP.BCCons{CP.BCBin{op}, cont}, CP.SPush{v_lhs, st})

def advance_semigroup(b: Nat, +a: Nat, +s0: CP.RecState) -> {CP.advance(b, CP.advance(a, s0)) == CP.advance(Nat.add(b, a), s0) : CP.RecState}:
  match b:
    case 0n:
      {==}
    case 1n++p:
      %advance_semigroup(p, a, s0) : {CP.RecStep{CP.advance(p, CP.advance(a, s0))} == CP.RecStep{_} : CP.RecState}
      {==}

def fbo_passes_sound(passes: Nat, +batch: Nat, +s0: CP.RecState) -> {CP.run_fbo_passes(passes, batch, s0) == CP.advance(Nat.mul(passes, batch), s0) : CP.RecState}:
  match passes:
    case 0n:
      {==}
    case 1n++p:
      %Equal.sym(
        CP.RecState,
        CP.run_fbo_passes(p, batch, s0),
        CP.advance(Nat.mul(p, batch), s0),
        fbo_passes_sound(p, batch, s0)
      ) : {CP.advance(batch, _) == CP.advance(Nat.add(batch, Nat.mul(p, batch)), s0) : CP.RecState}
      advance_semigroup(batch, Nat.mul(p, batch), s0)

def seq_map_tag_fusion(+f: CP.OpTag, +g: CP.OpTag, xs: CP.Seq<CP.TaggedVal>) -> {CP.seq_map_tag(f, CP.seq_map_tag(g, xs)) == CP.seq_map_tag(CP.TagComp{f, g}, xs) : CP.Seq<CP.TaggedVal>}:
  match xs:
    case CP.SeqNil{}:
      {==}
    case CP.SeqCons{+hd, +tl}:
      %seq_map_tag_fusion(f, g, tl) : {CP.SeqCons{CP.apply_tag(f, CP.apply_tag(g, hd)), CP.seq_map_tag(f, CP.seq_map_tag(g, tl))} == CP.SeqCons{CP.apply_tag(f, CP.apply_tag(g, hd)), _} : CP.Seq<CP.TaggedVal>}
      {==}

def seq_flatten_append(-A: Data, xss: CP.Seq<CP.Seq<A>>, +yss: CP.Seq<CP.Seq<A>>) -> {CP.seq_flatten(A, CP.seq_append(CP.Seq<A>, xss, yss)) == CP.seq_append(A, CP.seq_flatten(A, xss), CP.seq_flatten(A, yss)) : CP.Seq<A>}:
  match xss:
    case CP.SeqNil{}:
      {==}
    case CP.SeqCons{+hd, +tl}:
      +rx = CP.seq_flatten(A, tl)
      +ry = CP.seq_flatten(A, yss)
      %Equal.sym(
        CP.Seq<A>,
        CP.seq_flatten(A, CP.seq_append(CP.Seq<A>, tl, yss)),
        CP.seq_append(A, rx, ry),
        seq_flatten_append(A, tl, yss)
      ) : {CP.seq_append(A, hd, _) == CP.seq_append(A, CP.seq_append(A, hd, rx), ry) : CP.Seq<A>}
      Equal.sym(CP.Seq<A>, CP.seq_append(A, CP.seq_append(A, hd, rx), ry), CP.seq_append(A, hd, CP.seq_append(A, rx, ry)), seq_append_assoc(A, hd, rx, ry))

def Laws.architectural_singularity_and_compositional_semantics_law(m, ir, st, a, b, passes, batch, s0, f, g, xs, A, xss, yss):
  (
    (({==}, mode_zero_fallbacks(m)), mode_zero_recompiles(m)),
    (
      (compile_ir_acc_sound(ir, CP.BCEnd{}, st), (advance_semigroup(b, a, s0), fbo_passes_sound(passes, batch, s0))),
      (seq_map_tag_fusion(f, g, xs), seq_flatten_append(A, xss, yss))
    )
  )

# =====================================================================
# 2. PROOF OF LAW 2: CONCURRENT & INTERACTIVE STATE-MACHINE INTEGRITY
# =====================================================================

def gpu_fence_le_1(st: CP.GpuFenceState) -> {Nat.is_le(CP.gpu_fence_inflight(st), 1n) == True{} : Bool}:
  match st:
    case CP.FenceIdle{}:
      {==}
    case CP.FenceInflight{id}:
      {==}

def gpu_fence_trace_le_1(evs: CP.Seq<CP.GpuFenceEvent>, st: CP.GpuFenceState) -> {Nat.is_le(CP.gpu_fence_inflight(CP.gpu_fence_run(evs, st)), 1n) == True{} : Bool}:
  match evs:
    case CP.SeqNil{}:
      gpu_fence_le_1(st)
    case CP.SeqCons{ev, rest}:
      gpu_fence_trace_le_1(rest, CP.gpu_fence_step(st, ev))

def worker_ch_le_1(st: CP.WorkerChannelState) -> {Nat.is_le(CP.worker_ch_inflight_count(st), 1n) == True{} : Bool}:
  match st:
    case CP.WChan{gen, has_if, if_gen, has_p, p_gen, comm}:
      match has_if:
        case False{}:
          {==}
        case True{}:
          {==}

def worker_ch_trace_le_1(evs: CP.Seq<CP.WorkerEvent>, st: CP.WorkerChannelState) -> {Nat.is_le(CP.worker_ch_inflight_count(CP.worker_ch_run(evs, st)), 1n) == True{} : Bool}:
  match evs:
    case CP.SeqNil{}:
      worker_ch_le_1(st)
    case CP.SeqCons{ev, rest}:
      worker_ch_trace_le_1(rest, CP.worker_ch_step(st, ev))

def worker_ch_rejects_stale(
  +gen: Nat,
  has_if: Bool,
  +if_gen: Nat,
  has_p: Bool,
  p_gen: Nat,
  comm: Nat,
  +job_gen: Nat,
  +h_stale: {Nat.is_eq(job_gen, gen) == False{} : Bool}
) -> {CP.worker_ch_accepts_completion(CP.WChan{gen, has_if, if_gen, has_p, p_gen, comm}, job_gen) == False{} : Bool}:
  match has_if:
    case False{}:
      {==}
    case True{}:
      %Equal.sym(Bool, Nat.is_eq(job_gen, gen), False{}, h_stale) : {Bool.and(Nat.is_eq(job_gen, if_gen), _) == False{} : Bool}
      and_false_r(Nat.is_eq(job_gen, if_gen))

def worker_ch_stale_preserves_commit_step(
  ok: Bool,
  +gen: Nat,
  has_p: Bool,
  p_gen: Nat,
  +comm: Nat,
  job_gen: Nat,
  h_false: {ok == False{} : Bool}
) -> {CP.worker_ch_committed_gen(CP.worker_ch_commit_step(ok, gen, has_p, p_gen, comm, job_gen)) == comm : Nat}:
  match ok has_p:
    case False{} True{}:
      {==}
    case False{} False{}:
      {==}
    case True{} True{}:
      %Equal.sym(Bool, True{}, False{}, h_false) : {CP.worker_ch_committed_gen(CP.worker_ch_commit_step(_, gen, True{}, p_gen, comm, job_gen)) == comm : Nat}
      {==}
    case True{} False{}:
      %Equal.sym(Bool, True{}, False{}, h_false) : {CP.worker_ch_committed_gen(CP.worker_ch_commit_step(_, gen, False{}, p_gen, comm, job_gen)) == comm : Nat}
      {==}

def worker_ch_stale_no_commit(
  +gen: Nat,
  +has_if: Bool,
  +if_gen: Nat,
  +has_p: Bool,
  +p_gen: Nat,
  +comm: Nat,
  +job_gen: Nat,
  +h_stale: {Nat.is_eq(job_gen, gen) == False{} : Bool}
) -> {CP.worker_ch_committed_gen(CP.worker_ch_step(CP.WChan{gen, has_if, if_gen, has_p, p_gen, comm}, CP.WComplete{job_gen})) == comm : Nat}:
  worker_ch_stale_preserves_commit_step(
    CP.worker_ch_accepts_completion(CP.WChan{gen, has_if, if_gen, has_p, p_gen, comm}, job_gen),
    gen,
    has_p,
    p_gen,
    comm,
    job_gen,
    worker_ch_rejects_stale(gen, has_if, if_gen, has_p, p_gen, comm, job_gen, h_stale)
  )

def quality_interacting_invariant(q: CP.RenderQualityInput) -> {CP.project_render_quality(CP.quality_set_interacting(q, True{})) == CP.project_render_quality(CP.quality_set_interacting(q, False{})) : CP.RenderQualityCert}:
  match q:
    case CP.QualityIn{pt, ss, cap, inter}:
      {==}

def Laws.concurrent_and_interactive_integrity_law(fevs, wevs, mode, ce, cc, ri, ns, rem, comp, tot, dd, A, cand, prev, gen, has_if, if_gen, has_p, p_gen, comm, job_gen, h_stale, q):
  (
    (gpu_fence_trace_le_1(fevs, CP.gpu_fence_start()), ({==}, {==})),
    (
      ({==}, {==}),
      (
        (
          worker_ch_trace_le_1(wevs, CP.worker_ch_start()),
          (
            worker_ch_rejects_stale(gen, has_if, if_gen, has_p, p_gen, comm, job_gen, h_stale),
            worker_ch_stale_no_commit(gen, has_if, if_gen, has_p, p_gen, comm, job_gen, h_stale)
          )
        ),
        quality_interacting_invariant(q)
      )
    )
  )

# =====================================================================
# 3. PROOF OF LAW 3: PRECISION, ERROR PROPAGATION, CAMERA & SHEETS
# =====================================================================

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

def tier_0_optimal(+req_bits: Nat, h24: {Nat.is_le(req_bits, 24n) == True{} : Bool}) -> {CP.certified_precision_tier(req_bits) == 0n : Nat}:
  %Equal.sym(Bool, Nat.is_le(req_bits, 24n), True{}, h24) : {CP.certified_tier_from_24(_, req_bits) == 0n : Nat}
  {==}

def tier_mono_48(
  le48_1: Bool,
  le48_2: Bool,
  +req1: Nat,
  +req2: Nat,
  +h12: {Nat.is_le(req1, req2) == True{} : Bool},
  +h48_1: {Nat.is_le(req1, 48n) == le48_1 : Bool},
  +h48_2: {Nat.is_le(req2, 48n) == le48_2 : Bool}
) -> {Nat.is_le(CP.certified_tier_from_48(le48_1), CP.certified_tier_from_48(le48_2)) == True{} : Bool}:
  match le48_1 le48_2:
    case True{} True{}:
      {==}
    case True{} False{}:
      {==}
    case False{} False{}:
      {==}
    case False{} True{}:
      +h_le48 = nat_le_trans(req1, req2, 48n, h12, h48_2)
      bool_eq_true_of_false_eq_true(False{}, Equal.trans(Bool, False{}, Nat.is_le(req1, 48n), True{}, Equal.sym(Bool, Nat.is_le(req1, 48n), False{}, h48_1), h_le48))

def tier_mono_24(
  le24_1: Bool,
  le24_2: Bool,
  +req1: Nat,
  +req2: Nat,
  +h12: {Nat.is_le(req1, req2) == True{} : Bool},
  +h24_1: {Nat.is_le(req1, 24n) == le24_1 : Bool},
  +h24_2: {Nat.is_le(req2, 24n) == le24_2 : Bool}
) -> {Nat.is_le(CP.certified_tier_from_24(le24_1, req1), CP.certified_tier_from_24(le24_2, req2)) == True{} : Bool}:
  match le24_1 le24_2:
    case True{} _:
      zero_le(CP.certified_tier_from_24(le24_2, req2))
    case False{} False{}:
      tier_mono_48(Nat.is_le(req1, 48n), Nat.is_le(req2, 48n), req1, req2, h12, {==}, {==})
    case False{} True{}:
      +h_le24 = nat_le_trans(req1, req2, 24n, h12, h24_2)
      bool_eq_true_of_false_eq_true(
        Nat.is_le(CP.certified_tier_from_24(False{}, req1), 0n),
        Equal.trans(Bool, False{}, Nat.is_le(req1, 24n), True{}, Equal.sym(Bool, Nat.is_le(req1, 24n), False{}, h24_1), h_le24)
      )

def tier_monotone(+req1: Nat, +req2: Nat, +h12: {Nat.is_le(req1, req2) == True{} : Bool}) -> {Nat.is_le(CP.certified_precision_tier(req1), CP.certified_precision_tier(req2)) == True{} : Bool}:
  tier_mono_24(Nat.is_le(req1, 24n), Nat.is_le(req2, 24n), req1, req2, h12, {==}, {==})

def err_chain_mono(steps: Nat, +lip: Nat, +delta: Nat, +e0: Nat, +e1: Nat, +he: {Nat.is_le(e0, e1) == True{} : Bool}) -> {Nat.is_le(CP.err_chain(steps, lip, delta, e0), CP.err_chain(steps, lip, delta, e1)) == True{} : Bool}:
  match steps:
    case 0n:
      he
    case 1n++p:
      nat_add_le_compat(
        Nat.mul(lip, CP.err_chain(p, lip, delta, e0)),
        Nat.mul(lip, CP.err_chain(p, lip, delta, e1)),
        delta,
        delta,
        nat_mul_le_r(lip, CP.err_chain(p, lip, delta, e0), CP.err_chain(p, lip, delta, e1), err_chain_mono(p, lip, delta, e0, e1, he)),
        nat_le_refl(delta)
      )

def grid_distinct_x(cr: Nat, ci: Nat, +px: Nat, py: Nat, zoom_exp: Nat, +x: Nat, y: Nat) -> {CP.grid_coord_eq(CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(px, 1n+x), 1n+Nat.add(px, x), add_succ_r(px, x)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), _), Nat.is_eq(Nat.add(py, y), Nat.add(py, y))), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(px, x), 1n+Nat.add(px, x)), False{}, neq_succ_self(Nat.add(px, x))) : {Bool.and(Bool.and(_, Nat.is_eq(Nat.add(py, y), Nat.add(py, y))), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  {==}

def grid_distinct_y(cr: Nat, ci: Nat, +px: Nat, +py: Nat, zoom_exp: Nat, +x: Nat, +y: Nat) -> {CP.grid_coord_eq(CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, 1n+y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(py, 1n+y), 1n+Nat.add(py, y), add_succ_r(py, y)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), Nat.is_eq(Nat.add(py, y), _)), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(py, y), 1n+Nat.add(py, y)), False{}, neq_succ_self(Nat.add(py, y))) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), _), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  %Equal.sym(Bool, Bool.and(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)), False{}), False{}, and_false_r(Nat.is_eq(Nat.add(px, x), Nat.add(px, x)))) : {Bool.and(_, Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  {==}

def grid_distinct_diag(cr: Nat, ci: Nat, +px: Nat, py: Nat, zoom_exp: Nat, +x: Nat, y: Nat) -> {CP.grid_coord_eq(CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y), CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, 1n+x, 1n+y)) == False{} : Bool}:
  %Equal.sym(Nat, Nat.add(px, 1n+x), 1n+Nat.add(px, x), add_succ_r(px, x)) : {Bool.and(Bool.and(Nat.is_eq(Nat.add(px, x), _), Nat.is_eq(Nat.add(py, y), Nat.add(py, 1n+y))), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  %Equal.sym(Bool, Nat.is_eq(Nat.add(px, x), 1n+Nat.add(px, x)), False{}, neq_succ_self(Nat.add(px, x))) : {Bool.and(Bool.and(_, Nat.is_eq(Nat.add(py, y), Nat.add(py, 1n+y))), Bool.and(Bool.and(Nat.is_eq(cr, cr), Nat.is_eq(ci, ci)), Nat.is_eq(zoom_exp, zoom_exp))) == False{} : Bool}
  {==}

def pan_x_rt(cr: Nat, ci: Nat, px: Nat, py: Nat, zoom_exp: Nat, delta: Nat, x: Nat, y: Nat) -> {CP.sample_grid(CP.cam_unpan_x(CP.cam_pan_x(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.GridCoord}:
  %Equal.sym(Nat, Nat.sub(Nat.add(delta, px), delta), px, add_sub_cancel(delta, px)) : {CP.sample_grid(CP.Camera{cr, ci, _, py, zoom_exp}, x, y) == CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.GridCoord}
  {==}

def pan_y_rt(cr: Nat, ci: Nat, px: Nat, py: Nat, zoom_exp: Nat, delta: Nat, x: Nat, y: Nat) -> {CP.sample_grid(CP.cam_unpan_y(CP.cam_pan_y(CP.Camera{cr, ci, px, py, zoom_exp}, delta), delta), x, y) == CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.GridCoord}:
  %Equal.sym(Nat, Nat.sub(Nat.add(delta, py), delta), py, add_sub_cancel(delta, py)) : {CP.sample_grid(CP.Camera{cr, ci, px, _, zoom_exp}, x, y) == CP.sample_grid(CP.Camera{cr, ci, px, py, zoom_exp}, x, y) : CP.GridCoord}
  {==}

def sheet_radius_le_4(mv: Bool, req: Nat) -> {Nat.is_le(CP.sheet_window_radius(mv, req), 4n) == True{} : Bool}:
  match mv:
    case False{}:
      {==}
    case True{}:
      min_le_r(Nat.div(Nat.sub(Nat.max(1n, req), 1n), 2n), 4n)

def sheet_count_le_9(+mv: Bool, +req: Nat) -> {Nat.is_le(CP.sheet_window_count(mv, req), 9n) == True{} : Bool}:
  +h_r = sheet_radius_le_4(mv, req)
  nat_add_le_compat(
    Nat.mul(2n, CP.sheet_window_radius(mv, req)),
    8n,
    1n,
    1n,
    nat_mul_le_r(2n, CP.sheet_window_radius(mv, req), 4n, h_r),
    {==}
  )

def Laws.precision_error_and_geometry_law(req_bits, req1, req2, h_req_le, h_req24, steps, lip, delta, e0, e1, h_err_le, cr, ci, px, py, zoom_exp, pan_d, x, y, mv, req_sheets):
  (
    (
      (certified_tier_adequate(req_bits), certified_tier_cost_dom(req_bits)),
      (tier_monotone(req1, req2, h_req_le), (tier_0_optimal(req_bits, h_req24), err_chain_mono(steps, lip, delta, e0, e1, h_err_le)))
    ),
    (
      (grid_distinct_x(cr, ci, px, py, zoom_exp, x, y), (grid_distinct_y(cr, ci, px, py, zoom_exp, x, y), grid_distinct_diag(cr, ci, px, py, zoom_exp, x, y))),
      (
        (pan_x_rt(cr, ci, px, py, zoom_exp, pan_d, x, y), pan_y_rt(cr, ci, px, py, zoom_exp, pan_d, x, y)),
        (min_le_r(Nat.add(368n, Nat.mul(zoom_exp, 4n)), 4096n), ({==}, sheet_count_le_9(mv, req_sheets)))
      )
    )
  )

# =====================================================================
# 4. PROOF OF LAW 4: PROJECT-WIDE MONOTONIC NON-REGRESSION & PROJECTION
# =====================================================================

def release_non_regressing_refl(r: CP.ReleaseProfile) -> {CP.is_non_regressing(r, r) == True{} : Bool}:
  match r:
    case CP.Release{+a, +b, +c, +d, +e, +f, +g, +k, +m, +q}:
      +cl = Bool.and(Bool.and(Nat.is_le(a, a), Nat.is_le(b, b)), Bool.and(Nat.is_le(c, c), Nat.is_le(d, d)))
      +cr = Bool.and(Bool.and(Nat.is_le(e, e), Nat.is_le(f, f)), Bool.and(Nat.is_le(g, g), Nat.is_le(k, k)))
      h_core = and_intro(
        cl,
        cr,
        and_intro(
          Bool.and(Nat.is_le(a, a), Nat.is_le(b, b)),
          Bool.and(Nat.is_le(c, c), Nat.is_le(d, d)),
          and_intro(Nat.is_le(a, a), Nat.is_le(b, b), nat_le_refl(a), nat_le_refl(b)),
          and_intro(Nat.is_le(c, c), Nat.is_le(d, d), nat_le_refl(c), nat_le_refl(d))
        ),
        and_intro(
          Bool.and(Nat.is_le(e, e), Nat.is_le(f, f)),
          Bool.and(Nat.is_le(g, g), Nat.is_le(k, k)),
          and_intro(Nat.is_le(e, e), Nat.is_le(f, f), nat_le_refl(e), nat_le_refl(f)),
          and_intro(Nat.is_le(g, g), Nat.is_le(k, k), nat_le_refl(g), nat_le_refl(k))
        )
      )
      h_pan = and_intro(Nat.is_le(m, m), Nat.is_le(q, q), nat_le_refl(m), nat_le_refl(q))
      and_intro(Bool.and(cl, cr), Bool.and(Nat.is_le(m, m), Nat.is_le(q, q)), h_core, h_pan)

def unified_non_regressing_refl(u: CP.UnifiedProfile) -> {CP.is_non_regressing_unified(u, u) == True{} : Bool}:
  match u:
    case CP.Unified{+a, +b, +c, +d, +e, +f, +g, +k, +m, +q}:
      +cl = Bool.and(Bool.and(Nat.is_le(a, a), Nat.is_le(b, b)), Bool.and(Nat.is_le(c, c), Nat.is_le(d, d)))
      +cr = Bool.and(Bool.and(Nat.is_le(e, e), Nat.is_le(f, f)), Bool.and(Nat.is_le(g, g), Nat.is_le(k, k)))
      h_core = and_intro(
        cl,
        cr,
        and_intro(
          Bool.and(Nat.is_le(a, a), Nat.is_le(b, b)),
          Bool.and(Nat.is_le(c, c), Nat.is_le(d, d)),
          and_intro(Nat.is_le(a, a), Nat.is_le(b, b), nat_le_refl(a), nat_le_refl(b)),
          and_intro(Nat.is_le(c, c), Nat.is_le(d, d), nat_le_refl(c), nat_le_refl(d))
        ),
        and_intro(
          Bool.and(Nat.is_le(e, e), Nat.is_le(f, f)),
          Bool.and(Nat.is_le(g, g), Nat.is_le(k, k)),
          and_intro(Nat.is_le(e, e), Nat.is_le(f, f), nat_le_refl(e), nat_le_refl(f)),
          and_intro(Nat.is_le(g, g), Nat.is_le(k, k), nat_le_refl(g), nat_le_refl(k))
        )
      )
      h_tail = and_intro(Nat.is_le(m, m), Nat.is_le(q, q), nat_le_refl(m), nat_le_refl(q))
      and_intro(Bool.and(cl, cr), Bool.and(Nat.is_le(m, m), Nat.is_le(q, q)), h_core, h_tail)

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
      +p01_c = Bool.and(p01_l, p01_r)
      +p01_p = Bool.and(Nat.is_le(m0, m1), Nat.is_le(q1, q0))
      +h01_c = and_true_l(p01_c, p01_p, h01)
      +h01_p = and_true_r(p01_c, p01_p, h01)
      +h01_l = and_true_l(p01_l, p01_r, h01_c)
      +h01_r = and_true_r(p01_l, p01_r, h01_c)
      +h01_ll = and_true_l(Bool.and(Nat.is_le(a0, a1), Nat.is_le(b0, b1)), Bool.and(Nat.is_le(c0, c1), Nat.is_le(d0, d1)), h01_l)
      +h01_lr = and_true_r(Bool.and(Nat.is_le(a0, a1), Nat.is_le(b0, b1)), Bool.and(Nat.is_le(c0, c1), Nat.is_le(d0, d1)), h01_l)
      +h01_rl = and_true_l(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g0, g1), Nat.is_le(k1, k0)), h01_r)
      +h01_rr = and_true_r(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g0, g1), Nat.is_le(k1, k0)), h01_r)

      +p12_l = Bool.and(Bool.and(Nat.is_le(a1, a2), Nat.is_le(b1, b2)), Bool.and(Nat.is_le(c1, c2), Nat.is_le(d1, d2)))
      +p12_r = Bool.and(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g1, g2), Nat.is_le(k2, k1)))
      +p12_c = Bool.and(p12_l, p12_r)
      +p12_p = Bool.and(Nat.is_le(m1, m2), Nat.is_le(q2, q1))
      +h12_c = and_true_l(p12_c, p12_p, h12)
      +h12_p = and_true_r(p12_c, p12_p, h12)
      +h12_l = and_true_l(p12_l, p12_r, h12_c)
      +h12_r = and_true_r(p12_l, p12_r, h12_c)
      +h12_ll = and_true_l(Bool.and(Nat.is_le(a1, a2), Nat.is_le(b1, b2)), Bool.and(Nat.is_le(c1, c2), Nat.is_le(d1, d2)), h12_l)
      +h12_lr = and_true_r(Bool.and(Nat.is_le(a1, a2), Nat.is_le(b1, b2)), Bool.and(Nat.is_le(c1, c2), Nat.is_le(d1, d2)), h12_l)
      +h12_rl = and_true_l(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g1, g2), Nat.is_le(k2, k1)), h12_r)
      +h12_rr = and_true_r(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g1, g2), Nat.is_le(k2, k1)), h12_r)

      ha02 = nat_le_trans(a0, a1, a2, and_true_l(Nat.is_le(a0, a1), Nat.is_le(b0, b1), h01_ll), and_true_l(Nat.is_le(a1, a2), Nat.is_le(b1, b2), h12_ll))
      hb02 = nat_le_trans(b0, b1, b2, and_true_r(Nat.is_le(a0, a1), Nat.is_le(b0, b1), h01_ll), and_true_r(Nat.is_le(a1, a2), Nat.is_le(b1, b2), h12_ll))
      hc02 = nat_le_trans(c0, c1, c2, and_true_l(Nat.is_le(c0, c1), Nat.is_le(d0, d1), h01_lr), and_true_l(Nat.is_le(c1, c2), Nat.is_le(d1, d2), h12_lr))
      hd02 = nat_le_trans(d0, d1, d2, and_true_r(Nat.is_le(c0, c1), Nat.is_le(d0, d1), h01_lr), and_true_r(Nat.is_le(c1, c2), Nat.is_le(d1, d2), h12_lr))
      he02 = nat_le_trans(e2, e1, e0, and_true_l(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl), and_true_l(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl))
      hf02 = nat_le_trans(f2, f1, f0, and_true_r(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl), and_true_r(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl))
      hg02 = nat_le_trans(g0, g1, g2, and_true_l(Nat.is_le(g0, g1), Nat.is_le(k1, k0), h01_rr), and_true_l(Nat.is_le(g1, g2), Nat.is_le(k2, k1), h12_rr))
      hk02 = nat_le_trans(k2, k1, k0, and_true_r(Nat.is_le(g1, g2), Nat.is_le(k2, k1), h12_rr), and_true_r(Nat.is_le(g0, g1), Nat.is_le(k1, k0), h01_rr))
      hm02 = nat_le_trans(m0, m1, m2, and_true_l(Nat.is_le(m0, m1), Nat.is_le(q1, q0), h01_p), and_true_l(Nat.is_le(m1, m2), Nat.is_le(q2, q1), h12_p))
      hq02 = nat_le_trans(q2, q1, q0, and_true_r(Nat.is_le(m1, m2), Nat.is_le(q2, q1), h12_p), and_true_r(Nat.is_le(m0, m1), Nat.is_le(q1, q0), h01_p))

      +p02_l = Bool.and(Bool.and(Nat.is_le(a0, a2), Nat.is_le(b0, b2)), Bool.and(Nat.is_le(c0, c2), Nat.is_le(d0, d2)))
      +p02_r = Bool.and(Bool.and(Nat.is_le(e2, e0), Nat.is_le(f2, f0)), Bool.and(Nat.is_le(g0, g2), Nat.is_le(k2, k0)))
      h02_c = and_intro(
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
      h02_p = and_intro(Nat.is_le(m0, m2), Nat.is_le(q2, q0), hm02, hq02)
      and_intro(Bool.and(p02_l, p02_r), Bool.and(Nat.is_le(m0, m2), Nat.is_le(q2, q0)), h02_c, h02_p)

def unified_non_regressing_trans(
  u0: CP.UnifiedProfile,
  u1: CP.UnifiedProfile,
  u2: CP.UnifiedProfile,
  +h01: {CP.is_non_regressing_unified(u0, u1) == True{} : Bool},
  +h12: {CP.is_non_regressing_unified(u1, u2) == True{} : Bool}
) -> {CP.is_non_regressing_unified(u0, u2) == True{} : Bool}:
  match u0 u1 u2:
    case CP.Unified{+a0, +b0, +c0, +d0, +e0, +f0, +g0, +k0, +m0, +q0} CP.Unified{+a1, +b1, +c1, +d1, +e1, +f1, +g1, +k1, +m1, +q1} CP.Unified{+a2, +b2, +c2, +d2, +e2, +f2, +g2, +k2, +m2, +q2}:
      +p01_l = Bool.and(Bool.and(Nat.is_le(a1, a0), Nat.is_le(b1, b0)), Bool.and(Nat.is_le(c1, c0), Nat.is_le(d1, d0)))
      +p01_r = Bool.and(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g1, g0), Nat.is_le(k1, k0)))
      +p01_c = Bool.and(p01_l, p01_r)
      +p01_p = Bool.and(Nat.is_le(m1, m0), Nat.is_le(q1, q0))
      +h01_c = and_true_l(p01_c, p01_p, h01)
      +h01_p = and_true_r(p01_c, p01_p, h01)
      +h01_l = and_true_l(p01_l, p01_r, h01_c)
      +h01_r = and_true_r(p01_l, p01_r, h01_c)
      +h01_ll = and_true_l(Bool.and(Nat.is_le(a1, a0), Nat.is_le(b1, b0)), Bool.and(Nat.is_le(c1, c0), Nat.is_le(d1, d0)), h01_l)
      +h01_lr = and_true_r(Bool.and(Nat.is_le(a1, a0), Nat.is_le(b1, b0)), Bool.and(Nat.is_le(c1, c0), Nat.is_le(d1, d0)), h01_l)
      +h01_rl = and_true_l(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g1, g0), Nat.is_le(k1, k0)), h01_r)
      +h01_rr = and_true_r(Bool.and(Nat.is_le(e1, e0), Nat.is_le(f1, f0)), Bool.and(Nat.is_le(g1, g0), Nat.is_le(k1, k0)), h01_r)

      +p12_l = Bool.and(Bool.and(Nat.is_le(a2, a1), Nat.is_le(b2, b1)), Bool.and(Nat.is_le(c2, c1), Nat.is_le(d2, d1)))
      +p12_r = Bool.and(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g2, g1), Nat.is_le(k2, k1)))
      +p12_c = Bool.and(p12_l, p12_r)
      +p12_p = Bool.and(Nat.is_le(m2, m1), Nat.is_le(q2, q1))
      +h12_c = and_true_l(p12_c, p12_p, h12)
      +h12_p = and_true_r(p12_c, p12_p, h12)
      +h12_l = and_true_l(p12_l, p12_r, h12_c)
      +h12_r = and_true_r(p12_l, p12_r, h12_c)
      +h12_ll = and_true_l(Bool.and(Nat.is_le(a2, a1), Nat.is_le(b2, b1)), Bool.and(Nat.is_le(c2, c1), Nat.is_le(d2, d1)), h12_l)
      +h12_lr = and_true_r(Bool.and(Nat.is_le(a2, a1), Nat.is_le(b2, b1)), Bool.and(Nat.is_le(c2, c1), Nat.is_le(d2, d1)), h12_l)
      +h12_rl = and_true_l(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g2, g1), Nat.is_le(k2, k1)), h12_r)
      +h12_rr = and_true_r(Bool.and(Nat.is_le(e2, e1), Nat.is_le(f2, f1)), Bool.and(Nat.is_le(g2, g1), Nat.is_le(k2, k1)), h12_r)

      ha02 = nat_le_trans(a2, a1, a0, and_true_l(Nat.is_le(a2, a1), Nat.is_le(b2, b1), h12_ll), and_true_l(Nat.is_le(a1, a0), Nat.is_le(b1, b0), h01_ll))
      hb02 = nat_le_trans(b2, b1, b0, and_true_r(Nat.is_le(a2, a1), Nat.is_le(b2, b1), h12_ll), and_true_r(Nat.is_le(a1, a0), Nat.is_le(b1, b0), h01_ll))
      hc02 = nat_le_trans(c2, c1, c0, and_true_l(Nat.is_le(c2, c1), Nat.is_le(d2, d1), h12_lr), and_true_l(Nat.is_le(c1, c0), Nat.is_le(d1, d0), h01_lr))
      hd02 = nat_le_trans(d2, d1, d0, and_true_r(Nat.is_le(c2, c1), Nat.is_le(d2, d1), h12_lr), and_true_r(Nat.is_le(c1, c0), Nat.is_le(d1, d0), h01_lr))
      he02 = nat_le_trans(e2, e1, e0, and_true_l(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl), and_true_l(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl))
      hf02 = nat_le_trans(f2, f1, f0, and_true_r(Nat.is_le(e2, e1), Nat.is_le(f2, f1), h12_rl), and_true_r(Nat.is_le(e1, e0), Nat.is_le(f1, f0), h01_rl))
      hg02 = nat_le_trans(g2, g1, g0, and_true_l(Nat.is_le(g2, g1), Nat.is_le(k2, k1), h12_rr), and_true_l(Nat.is_le(g1, g0), Nat.is_le(k1, k0), h01_rr))
      hk02 = nat_le_trans(k2, k1, k0, and_true_r(Nat.is_le(g2, g1), Nat.is_le(k2, k1), h12_rr), and_true_r(Nat.is_le(g1, g0), Nat.is_le(k1, k0), h01_rr))
      hm02 = nat_le_trans(m2, m1, m0, and_true_l(Nat.is_le(m2, m1), Nat.is_le(q2, q1), h12_p), and_true_l(Nat.is_le(m1, m0), Nat.is_le(q1, q0), h01_p))
      hq02 = nat_le_trans(q2, q1, q0, and_true_r(Nat.is_le(m2, m1), Nat.is_le(q2, q1), h12_p), and_true_r(Nat.is_le(m1, m0), Nat.is_le(q1, q0), h01_p))

      +p02_l = Bool.and(Bool.and(Nat.is_le(a2, a0), Nat.is_le(b2, b0)), Bool.and(Nat.is_le(c2, c0), Nat.is_le(d2, d0)))
      +p02_r = Bool.and(Bool.and(Nat.is_le(e2, e0), Nat.is_le(f2, f0)), Bool.and(Nat.is_le(g2, g0), Nat.is_le(k2, k0)))
      h02_c = and_intro(
        p02_l,
        p02_r,
        and_intro(
          Bool.and(Nat.is_le(a2, a0), Nat.is_le(b2, b0)),
          Bool.and(Nat.is_le(c2, c0), Nat.is_le(d2, d0)),
          and_intro(Nat.is_le(a2, a0), Nat.is_le(b2, b0), ha02, hb02),
          and_intro(Nat.is_le(c2, c0), Nat.is_le(d2, d0), hc02, hd02)
        ),
        and_intro(
          Bool.and(Nat.is_le(e2, e0), Nat.is_le(f2, f0)),
          Bool.and(Nat.is_le(g2, g0), Nat.is_le(k2, k0)),
          and_intro(Nat.is_le(e2, e0), Nat.is_le(f2, f0), he02, hf02),
          and_intro(Nat.is_le(g2, g0), Nat.is_le(k2, k0), hg02, hk02)
        )
      )
      h02_p = and_intro(Nat.is_le(m2, m0), Nat.is_le(q2, q0), hm02, hq02)
      and_intro(Bool.and(p02_l, p02_r), Bool.and(Nat.is_le(m2, m0), Nat.is_le(q2, q0)), h02_c, h02_p)

def project_non_regressing_refl(p: CP.ProjectReleaseProfile) -> {CP.is_non_regressing_project(p, p) == True{} : Bool}:
  match p:
    case CP.ProjectRelease{+dc, +u}:
      and_intro(
        CP.is_non_regressing(dc, dc),
        CP.is_non_regressing_unified(u, u),
        release_non_regressing_refl(dc),
        unified_non_regressing_refl(u)
      )

def project_dc_projection(
  r0: CP.ProjectReleaseProfile,
  r1: CP.ProjectReleaseProfile,
  +h01: {CP.is_non_regressing_project(r0, r1) == True{} : Bool}
) -> {CP.is_non_regressing(CP.project_dc(r0), CP.project_dc(r1)) == True{} : Bool}:
  match r0 r1:
    case CP.ProjectRelease{+dc0, +u0} CP.ProjectRelease{+dc1, +u1}:
      and_true_l(CP.is_non_regressing(dc0, dc1), CP.is_non_regressing_unified(u0, u1), h01)

def project_non_regressing_trans(
  r0: CP.ProjectReleaseProfile,
  r1: CP.ProjectReleaseProfile,
  r2: CP.ProjectReleaseProfile,
  +h01: {CP.is_non_regressing_project(r0, r1) == True{} : Bool},
  +h12: {CP.is_non_regressing_project(r1, r2) == True{} : Bool}
) -> {CP.is_non_regressing_project(r0, r2) == True{} : Bool}:
  match r0 r1 r2:
    case CP.ProjectRelease{+dc0, +u0} CP.ProjectRelease{+dc1, +u1} CP.ProjectRelease{+dc2, +u2}:
      hdc01 = and_true_l(CP.is_non_regressing(dc0, dc1), CP.is_non_regressing_unified(u0, u1), h01)
      hu01 = and_true_r(CP.is_non_regressing(dc0, dc1), CP.is_non_regressing_unified(u0, u1), h01)
      hdc12 = and_true_l(CP.is_non_regressing(dc1, dc2), CP.is_non_regressing_unified(u1, u2), h12)
      hu12 = and_true_r(CP.is_non_regressing(dc1, dc2), CP.is_non_regressing_unified(u1, u2), h12)
      and_intro(
        CP.is_non_regressing(dc0, dc2),
        CP.is_non_regressing_unified(u0, u2),
        release_non_regressing_trans(dc0, dc1, dc2, hdc01, hdc12),
        unified_non_regressing_trans(u0, u1, u2, hu01, hu12)
      )

def project_gate_safe(ok: Bool, +prev: CP.ProjectReleaseProfile, +cand: CP.ProjectReleaseProfile, h: {CP.is_non_regressing_project(prev, cand) == ok : Bool}) -> {CP.is_non_regressing_project(prev, CP.project_gate_step(ok, prev, cand)) == True{} : Bool}:
  match ok:
    case True{}:
      h
    case False{}:
      project_non_regressing_refl(prev)

def accept_project_release_safe(+prev: CP.ProjectReleaseProfile, +cand: CP.ProjectReleaseProfile) -> {CP.is_non_regressing_project(prev, CP.accept_project_release(prev, cand)) == True{} : Bool}:
  project_gate_safe(CP.is_non_regressing_project(prev, cand), prev, cand, {==})

def accept_project_release_rejects(+prev: CP.ProjectReleaseProfile, +cand: CP.ProjectReleaseProfile, h: {CP.is_non_regressing_project(prev, cand) == False{} : Bool}) -> {CP.accept_project_release(prev, cand) == prev : CP.ProjectReleaseProfile}:
  %Equal.sym(Bool, CP.is_non_regressing_project(prev, cand), False{}, h) : {CP.project_gate_step(_, prev, cand) == prev : CP.ProjectReleaseProfile}
  {==}

def project_chain_never_regresses(chain: CP.ProjectReleaseChain, +baseline: CP.ProjectReleaseProfile, +cur: CP.ProjectReleaseProfile, h: {CP.is_non_regressing_project(baseline, cur) == True{} : Bool}) -> {CP.is_non_regressing_project(baseline, CP.apply_project_release_chain(chain, cur)) == True{} : Bool}:
  match chain:
    case CP.PChainEnd{}:
      h
    case CP.PChainEdit{+cand, rest}:
      project_chain_never_regresses(
        rest,
        baseline,
        CP.accept_project_release(cur, cand),
        project_non_regressing_trans(baseline, cur, CP.accept_project_release(cur, cand), h, accept_project_release_safe(cur, cand))
      )

def project_chain_safe_from_baseline(chain: CP.ProjectReleaseChain, +baseline: CP.ProjectReleaseProfile) -> {CP.is_non_regressing_project(baseline, CP.apply_project_release_chain(chain, baseline)) == True{} : Bool}:
  project_chain_never_regresses(chain, baseline, baseline, project_non_regressing_refl(baseline))

def Laws.project_monotonic_non_regression_law(r0, r1, r2, h01, h12, prev, cand, hrej, baseline, chain):
  (
    (project_non_regressing_refl(r0), project_non_regressing_trans(r0, r1, r2, h01, h12)),
    (
      (accept_project_release_safe(prev, cand), accept_project_release_rejects(prev, cand, hrej)),
      (project_chain_safe_from_baseline(chain, baseline), project_dc_projection(r0, r1, h01))
    )
  )
