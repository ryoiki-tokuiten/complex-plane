# Unified Complex Analysis — Project-Wide Bend 2 Formal Specification
# ===================================================================
# Pure, honest, zero-stub formal model and executable JS runtime controllers.
# Covers:
#   Law 1: Architectural Singularity, Zero Fallbacks & Compositional Semantics
#   Law 2: Concurrent & Interactive State-Machine Integrity (GPU + Workers)
#   Law 3: Precision Adequacy, Error Amplification, Camera & Riemann Sheets
#   Law 4: Project-Wide Monotonic Non-Regression & DC Preservation Gate
# ===================================================================

import Base

# =====================================================================
# 1. CONSTITUTIONAL SINGULARITY & STATIC ZERO-FALLBACK DISPATCH (LAW 1)
# =====================================================================

def constitutional_law_count() -> Nat:
  4n

def max_constitutional_laws() -> Nat:
  4n

type AppMode is Data:
  ModeDC{}
  ModeContour2D{}
  ModeRiemann3D{}
  ModeRealPlots{}
  ModeManifolds3D{}
  ModeImageWarp{}
  ModeVectorField{}
  ModeParticles{}
  ModeStreamlines{}
  ModeCurves{}
  ModeAnalysis{}
  ModeSignal{}

type ExecutionProfile is Data:
  ProfDC{}
  ProfField{}
  ProfPointFlow{}
  ProfCpuPrepared{}
  ProfSignal{}

def profile_of_mode(m: AppMode) -> ExecutionProfile:
  match m:
    case ModeDC{}:
      ProfDC{}
    case ModeContour2D{}:
      ProfField{}
    case ModeRiemann3D{}:
      ProfField{}
    case ModeRealPlots{}:
      ProfField{}
    case ModeManifolds3D{}:
      ProfField{}
    case ModeImageWarp{}:
      ProfField{}
    case ModeVectorField{}:
      ProfPointFlow{}
    case ModeParticles{}:
      ProfPointFlow{}
    case ModeStreamlines{}:
      ProfPointFlow{}
    case ModeCurves{}:
      ProfCpuPrepared{}
    case ModeAnalysis{}:
      ProfCpuPrepared{}
    case ModeSignal{}:
      ProfSignal{}

def profile_fallback_count(p: ExecutionProfile) -> Nat:
  match p:
    case ProfDC{}:
      0n
    case ProfField{}:
      0n
    case ProfPointFlow{}:
      0n
    case ProfCpuPrepared{}:
      0n
    case ProfSignal{}:
      0n

def profile_edit_recompiles(p: ExecutionProfile) -> Nat:
  match p:
    case ProfDC{}:
      0n
    case ProfField{}:
      0n
    case ProfPointFlow{}:
      0n
    case ProfCpuPrepared{}:
      0n
    case ProfSignal{}:
      0n

def mode_fallback_count(m: AppMode) -> Nat:
  profile_fallback_count(profile_of_mode(m))

def mode_edit_recompiles(m: AppMode) -> Nat:
  profile_edit_recompiles(profile_of_mode(m))

# =====================================================================
# 2. FREE-ALGEBRA CANONICAL IR & BYTECODE COMPILER SOUNDNESS (LAW 1)
# =====================================================================
# Evaluates over the Initial / Free Semantic Algebra `SemVal` with NO toy
# trig/rcp stubs. By initiality, proving stack-VM compilation equals
# AST evaluation on the free algebra guarantees semantic preservation for
# every concrete numeric carrier (FP32, FP48, FP96, Float64, BigFixed).

type UnOp is Data:
  OpNeg{}
  OpSq{}
  OpRcp{}
  OpPrim{id: Nat}
  OpBranchPrim{id: Nat, sheet: Nat}
  OpFact{}

type BinOp is Data:
  OpAdd{}
  OpSub{}
  OpMul{}
  OpDiv{}
  OpPow{}
  OpPackComplex{}

type CanonIR is Data:
  IRVarZ{}
  IRVarC{}
  IRVarX{}
  IRVarY{}
  IRSeqSlot{slot: Nat}
  IRConst{cid: Nat}
  IRUn{op: UnOp, arg: CanonIR}
  IRBin{op: BinOp, lhs: CanonIR, rhs: CanonIR}

type SemVal is Data:
  SZero{}
  SVarZ{}
  SVarC{}
  SVarX{}
  SVarY{}
  SSeq{slot: Nat}
  SConst{cid: Nat}
  SUn{op: UnOp, arg: SemVal}
  SBin{op: BinOp, lhs: SemVal, rhs: SemVal}

type BCInstr is Data:
  BCPushZ{}
  BCPushC{}
  BCPushX{}
  BCPushY{}
  BCPushSeq{slot: Nat}
  BCPushConst{cid: Nat}
  BCUn{op: UnOp}
  BCBin{op: BinOp}

type BCProg is Data:
  BCEnd{}
  BCCons{hd: BCInstr, tl: BCProg}

type ValStack is Data:
  SEmpty{}
  SPush{top: SemVal, rest: ValStack}

def eval_ir(ir: CanonIR) -> SemVal:
  match ir:
    case IRVarZ{}:
      SVarZ{}
    case IRVarC{}:
      SVarC{}
    case IRVarX{}:
      SVarX{}
    case IRVarY{}:
      SVarY{}
    case IRSeqSlot{slot}:
      SSeq{slot}
    case IRConst{cid}:
      SConst{cid}
    case IRUn{op, arg}:
      SUn{op, eval_ir(arg)}
    case IRBin{op, lhs, rhs}:
      SBin{op, eval_ir(lhs), eval_ir(rhs)}

def compile_ir_acc(ir: CanonIR, cont: BCProg) -> BCProg:
  match ir:
    case IRVarZ{}:
      BCCons{BCPushZ{}, cont}
    case IRVarC{}:
      BCCons{BCPushC{}, cont}
    case IRVarX{}:
      BCCons{BCPushX{}, cont}
    case IRVarY{}:
      BCCons{BCPushY{}, cont}
    case IRSeqSlot{slot}:
      BCCons{BCPushSeq{slot}, cont}
    case IRConst{cid}:
      BCCons{BCPushConst{cid}, cont}
    case IRUn{op, arg}:
      compile_ir_acc(arg, BCCons{BCUn{op}, cont})
    case IRBin{op, lhs, rhs}:
      compile_ir_acc(lhs, compile_ir_acc(rhs, BCCons{BCBin{op}, cont}))

def compile_ir(ir: CanonIR) -> BCProg:
  compile_ir_acc(ir, BCEnd{})

def eval_bc(prog: BCProg, st: ValStack) -> ValStack:
  match prog:
    case BCEnd{}:
      st
    case BCCons{hd, tl}:
      match hd:
        case BCPushZ{}:
          eval_bc(tl, SPush{SVarZ{}, st})
        case BCPushC{}:
          eval_bc(tl, SPush{SVarC{}, st})
        case BCPushX{}:
          eval_bc(tl, SPush{SVarX{}, st})
        case BCPushY{}:
          eval_bc(tl, SPush{SVarY{}, st})
        case BCPushSeq{slot}:
          eval_bc(tl, SPush{SSeq{slot}, st})
        case BCPushConst{cid}:
          eval_bc(tl, SPush{SConst{cid}, st})
        case BCUn{op}:
          match st:
            case SEmpty{}:
              eval_bc(tl, SPush{SUn{op, SZero{}}, SEmpty{}})
            case SPush{a, rest}:
              eval_bc(tl, SPush{SUn{op, a}, rest})
        case BCBin{op}:
          match st:
            case SEmpty{}:
              eval_bc(tl, SPush{SBin{op, SZero{}, SZero{}}, SEmpty{}})
            case SPush{b, rest1}:
              match rest1:
                case SEmpty{}:
                  eval_bc(tl, SPush{SBin{op, SZero{}, b}, SEmpty{}})
                case SPush{a, rest2}:
                  eval_bc(tl, SPush{SBin{op, a, b}, rest2})

# =====================================================================
# 3. FULL-STATE RECURRENCE SEMIGROUP, MAP FUSION & MONOID CHUNKING (LAW 1)
# =====================================================================
# Initial endomorphism algebra `RecState` covers arbitrary full observable
# recurrence state (value, seed, step, settled sentinel, attractor prevDiff2).
# Free functor `OpTag` + Free Monoid `Seq<A>` cover map fusion and chunked
# associative reductions (sum/product/min/max/avg) with zero closure stubs.

type RecState is Data:
  RecSeed{id: Nat}
  RecStep{prev: RecState}

def advance(steps: Nat, s: RecState) -> RecState:
  match steps:
    case 0n:
      s
    case 1n+p:
      RecStep{advance(p, s)}

def run_fbo_passes(passes: Nat, +batch_size: Nat, s: RecState) -> RecState:
  match passes:
    case 0n:
      s
    case 1n+p:
      advance(batch_size, run_fbo_passes(p, batch_size, s))

type Seq<-A: Data> is Data:
  SeqNil{}
  SeqCons{hd: A, tl: Seq<A>}

def seq_append(-A: Data, xs: Seq<A>, ys: Seq<A>) -> Seq<A>:
  match xs:
    case SeqNil{}:
      ys
    case SeqCons{hd, tl}:
      SeqCons{hd, seq_append(A, tl, ys)}

type OpTag is Data:
  TagLeaf{id: Nat}
  TagComp{outer: OpTag, inner: OpTag}

type TaggedVal is Data:
  TAtom{id: Nat}
  TApp{op_id: Nat, arg: TaggedVal}

def apply_tag(tag: OpTag, v: TaggedVal) -> TaggedVal:
  match tag:
    case TagLeaf{id}:
      TApp{id, v}
    case TagComp{outer, inner}:
      apply_tag(outer, apply_tag(inner, v))

def seq_map_tag(+tag: OpTag, xs: Seq<TaggedVal>) -> Seq<TaggedVal>:
  match xs:
    case SeqNil{}:
      SeqNil{}
    case SeqCons{hd, tl}:
      SeqCons{apply_tag(tag, hd), seq_map_tag(tag, tl)}

def seq_flatten(-A: Data, xss: Seq<Seq<A>>) -> Seq<A>:
  match xss:
    case SeqNil{}:
      SeqNil{}
    case SeqCons{hd, tl}:
      seq_append(A, hd, seq_flatten(A, tl))

# =====================================================================
# 4. CONCURRENT & INTERACTIVE STATE MACHINES (LAW 2 — COMPILED TO JS)
# =====================================================================

# --- 4A. Non-Blocking GPU Fence State Machine ---

type GpuFenceState is Data:
  FenceIdle{}
  FenceInflight{job_id: Nat}

type GpuFenceEvent is Data:
  EvSubmit{job_id: Nat}
  EvPollDone{}
  EvPollBusy{}
  EvPreempt{}

def gpu_fence_start() -> GpuFenceState:
  FenceIdle{}

def f_ev_submit(job_id: Nat) -> GpuFenceEvent:
  EvSubmit{job_id}

def f_ev_poll_done() -> GpuFenceEvent:
  EvPollDone{}

def f_ev_poll_busy() -> GpuFenceEvent:
  EvPollBusy{}

def f_ev_preempt() -> GpuFenceEvent:
  EvPreempt{}

def gpu_fence_inflight(st: GpuFenceState) -> Nat:
  match st:
    case FenceIdle{}:
      0n
    case FenceInflight{job_id}:
      1n

def gpu_fence_step(st: GpuFenceState, ev: GpuFenceEvent) -> GpuFenceState:
  match st ev:
    case FenceIdle{} EvSubmit{job_id}:
      FenceInflight{job_id}
    case FenceIdle{} EvPollDone{}:
      FenceIdle{}
    case FenceIdle{} EvPollBusy{}:
      FenceIdle{}
    case FenceIdle{} EvPreempt{}:
      FenceIdle{}
    case FenceInflight{cur} EvSubmit{job_id}:
      FenceInflight{cur}
    case FenceInflight{cur} EvPollDone{}:
      FenceIdle{}
    case FenceInflight{cur} EvPollBusy{}:
      FenceInflight{cur}
    case FenceInflight{cur} EvPreempt{}:
      FenceIdle{}

def gpu_fence_run(evs: Seq<GpuFenceEvent>, st: GpuFenceState) -> GpuFenceState:
  match evs:
    case SeqNil{}:
      st
    case SeqCons{ev, rest}:
      gpu_fence_run(rest, gpu_fence_step(st, ev))

# --- 4B. Live UI & 3-FBO Atomic Display Swap State Machine ---

type LiveUIState is Data:
  LiveUIState{
    mode: Nat,
    chain_enabled: Bool,
    chain_count: Nat,
    read_idx: Nat,
    has_display: Bool,
    need_seed_pass: Bool,
    remaining_steps: Nat,
    completed_steps: Nat,
    active_total_steps: Nat,
    dirty_display: Bool
  }

def live_ui_has_display(st: LiveUIState) -> Bool:
  match st:
    case LiveUIState{mode, ce, cc, ri, hd, ns, rem, comp, tot, dd}:
      hd

def live_ui_total_steps(mode: Nat, chain_enabled: Bool, chain_count: Nat) -> Nat:
  match chain_enabled:
    case False{}:
      1n
    case True{}:
      Nat.max(1n, chain_count)

def live_ui_is_recurrence(mode: Nat, chain_enabled: Bool) -> Nat:
  match mode chain_enabled:
    case _ False{}:
      0n
    case 0n True{}:
      0n
    case 1n True{}:
      1n
    case 2n+_ True{}:
      2n

def live_ui_start() -> LiveUIState:
  LiveUIState{0n, False{}, 1n, 0n, False{}, True{}, 1n, 0n, 1n, True{}}

def live_ui_preempt(st: LiveUIState) -> LiveUIState:
  match st:
    case LiveUIState{+mode, +ce, +cc, ri, +hd, ns, rem, comp, tot, dd}:
      +total = live_ui_total_steps(mode, ce, cc)
      LiveUIState{mode, ce, cc, ri, hd, True{}, total, 0n, total, Bool.or(hd, dd)}

def flip_bit(b: Nat) -> Nat:
  match b:
    case 0n:
      1n
    case 1n+_:
      0n

def live_ui_step_batch(st: LiveUIState, +batch_cap: Nat) -> LiveUIState:
  match st:
    case LiveUIState{mode, ce, cc, ri, +hd, ns, +rem, comp, tot, dd}:
      match rem:
        case 0n:
          LiveUIState{mode, ce, cc, ri, hd, False{}, 0n, comp, tot, dd}
        case 1n+rem_p:
          +step = Nat.min(1n+rem_p, Nat.max(1n, batch_cap))
          +rem2 = Nat.sub(1n+rem_p, step)
          +comp2 = Nat.add(comp, step)
          +done = Nat.is_eq(rem2, 0n)
          +ri2 = flip_bit(ri)
          LiveUIState{mode, ce, cc, ri2, Bool.or(done, hd), False{}, rem2, comp2, tot, Bool.or(done, Bool.or(hd, dd))}

def live_ui_must_present(did_gl_work: Bool, st: LiveUIState) -> Bool:
  match st:
    case LiveUIState{mode, ce, cc, ri, +hd, ns, rem, comp, tot, +dd}:
      Bool.and(hd, Bool.or(did_gl_work, dd))

def fbo_present_on_completion(-A: Data, remaining: Nat, candidate: A, previous: A) -> A:
  match remaining:
    case 0n:
      candidate
    case 1n+_:
      previous

def ssaa_effective_tex_cap() -> Nat:
  8192n

def max_frame_wait_us() -> Nat:
  8333n

def max_safe_inlined_stmts() -> Nat:
  24000n

def live_ui_certified_batch_cap_fast(tier: Nat) -> Nat:
  match tier:
    case 0n:
      64n
    case 1n+t1:
      match t1:
        case 0n:
          32n
        case 1n+_:
          16n

def live_ui_certified_batch_cap_heavy(tier: Nat) -> Nat:
  match tier:
    case 0n:
      8n
    case 1n+t1:
      match t1:
        case 0n:
          4n
        case 1n+_:
          2n

def live_ui_certified_batch_cap(frames: Nat, op_cost_class: Nat, tier: Nat) -> Nat:
  match op_cost_class:
    case 0n:
      live_ui_certified_batch_cap_fast(tier)
    case 1n+_:
      live_ui_certified_batch_cap_heavy(tier)

# --- 4C. Worker Channel State Machine (Request-Level Monotonic Generation) ---

type WorkerChannelState is Data:
  WChan{
    gen: Nat,
    has_inflight: Bool,
    inflight_gen: Nat,
    has_pending: Bool,
    pending_gen: Nat,
    committed_gen: Nat
  }

type WorkerEvent is Data:
  WQueryNew{}
  WQueryCacheHit{}
  WCancel{}
  WComplete{job_gen: Nat}
  WPreemptDispatch{}

def worker_ch_start() -> WorkerChannelState:
  WChan{0n, False{}, 0n, False{}, 0n, 0n}

def w_ev_query_new() -> WorkerEvent:
  WQueryNew{}

def w_ev_cache_hit() -> WorkerEvent:
  WQueryCacheHit{}

def w_ev_cancel() -> WorkerEvent:
  WCancel{}

def w_ev_complete(job_gen: Nat) -> WorkerEvent:
  WComplete{job_gen}

def w_ev_preempt() -> WorkerEvent:
  WPreemptDispatch{}

def worker_ch_inflight_count(st: WorkerChannelState) -> Nat:
  match st:
    case WChan{gen, has_if, if_gen, has_p, p_gen, comm}:
      match has_if:
        case False{}:
          0n
        case True{}:
          1n

def worker_ch_accepts_completion(st: WorkerChannelState, +job_gen: Nat) -> Bool:
  match st:
    case WChan{gen, has_if, if_gen, has_p, p_gen, comm}:
      Bool.and(has_if, Bool.and(Nat.is_eq(job_gen, if_gen), Nat.is_eq(job_gen, gen)))

def worker_ch_commit_step(accept: Bool, gen: Nat, has_p: Bool, p_gen: Nat, comm: Nat, job_gen: Nat) -> WorkerChannelState:
  match accept:
    case True{}:
      match has_p:
        case True{}:
          WChan{gen, True{}, p_gen, False{}, 0n, job_gen}
        case False{}:
          WChan{gen, False{}, 0n, False{}, 0n, job_gen}
    case False{}:
      match has_p:
        case True{}:
          WChan{gen, True{}, p_gen, False{}, 0n, comm}
        case False{}:
          WChan{gen, False{}, 0n, False{}, 0n, comm}

def worker_ch_step_ev(ev: WorkerEvent, st: WorkerChannelState) -> WorkerChannelState:
  match ev st:
    case WQueryNew{} WChan{+gen, False{}, if_gen, has_p, p_gen, comm}:
      WChan{1n+gen, True{}, 1n+gen, False{}, 0n, comm}
    case WQueryNew{} WChan{+gen, True{}, if_gen, has_p, p_gen, comm}:
      WChan{1n+gen, True{}, if_gen, True{}, 1n+gen, comm}
    case WQueryCacheHit{} WChan{+gen, has_if, if_gen, has_p, p_gen, comm}:
      WChan{1n+gen, has_if, if_gen, False{}, 0n, 1n+gen}
    case WCancel{} WChan{+gen, has_if, if_gen, has_p, p_gen, comm}:
      WChan{1n+gen, False{}, 0n, False{}, 0n, comm}
    case WComplete{+job_gen} WChan{+gen, +has_if, +if_gen, +has_p, +p_gen, +comm}:
      worker_ch_commit_step(
        worker_ch_accepts_completion(WChan{gen, has_if, if_gen, has_p, p_gen, comm}, job_gen),
        gen,
        has_p,
        p_gen,
        comm,
        job_gen
      )
    case WPreemptDispatch{} WChan{gen, has_if, if_gen, True{}, p_gen, comm}:
      WChan{gen, True{}, p_gen, False{}, 0n, comm}
    case WPreemptDispatch{} WChan{gen, has_if, if_gen, False{}, p_gen, comm}:
      WChan{gen, False{}, 0n, False{}, 0n, comm}

def worker_ch_step(st: WorkerChannelState, ev: WorkerEvent) -> WorkerChannelState:
  worker_ch_step_ev(ev, st)

def worker_ch_committed_gen(st: WorkerChannelState) -> Nat:
  match st:
    case WChan{gen, has_if, if_gen, has_p, p_gen, comm}:
      comm

def worker_ch_run(evs: Seq<WorkerEvent>, st: WorkerChannelState) -> WorkerChannelState:
  match evs:
    case SeqNil{}:
      st
    case SeqCons{ev, rest}:
      worker_ch_run(rest, worker_ch_step(st, ev))

# --- 4D. Interaction-Invariant Render Quality Projection ---

type RenderQualityInput is Data:
  QualityIn{
    precision_tier: Nat,
    ssaa_scale: Nat,
    tex_cap: Nat,
    is_interacting: Bool
  }

type RenderQualityCert is Data:
  QualityCert{
    precision_tier: Nat,
    ssaa_scale: Nat,
    tex_cap: Nat
  }

def quality_set_interacting(q: RenderQualityInput, interacting: Bool) -> RenderQualityInput:
  match q:
    case QualityIn{pt, ss, cap, _}:
      QualityIn{pt, ss, cap, interacting}

def project_render_quality(q: RenderQualityInput) -> RenderQualityCert:
  match q:
    case QualityIn{pt, ss, cap, _}:
      QualityCert{pt, ss, cap}

# =====================================================================
# 5. PRECISION TIERS, ERROR AMPLIFICATION, CAMERA & SHEETS (LAW 3)
# =====================================================================

def err_step(lip: Nat, prev_err: Nat, delta: Nat) -> Nat:
  Nat.add(Nat.mul(lip, prev_err), delta)

def err_chain(steps: Nat, +lip: Nat, +delta: Nat, e0: Nat) -> Nat:
  match steps:
    case 0n:
      e0
    case 1n+p:
      err_step(lip, err_chain(p, lip, delta, e0), delta)

def certified_tier_from_48(le48: Bool) -> Nat:
  match le48:
    case True{}:
      1n
    case False{}:
      2n

def certified_tier_from_24(le24: Bool, req_bits: Nat) -> Nat:
  match le24:
    case True{}:
      0n
    case False{}:
      certified_tier_from_48(Nat.is_le(req_bits, 48n))

def certified_precision_tier(+req_bits: Nat) -> Nat:
  certified_tier_from_24(Nat.is_le(req_bits, 24n), req_bits)

def tier_mantissa_bits(tier: Nat) -> Nat:
  match tier:
    case 0n:
      24n
    case 1n+t1:
      match t1:
        case 0n:
          48n
        case 1n+_:
          96n

def tier_word_cost(tier: Nat) -> Nat:
  match tier:
    case 0n:
      1n
    case 1n+t1:
      match t1:
        case 0n:
          4n
        case 1n+_:
          16n

def qs96_unconditional_cost() -> Nat:
  16n

# --- 5C. Unified Scale-Invariant Dynamic-Width BigInt Camera ---

type Camera is Data:
  Camera{
    center_re: Nat,
    center_im: Nat,
    pan_x: Nat,
    pan_y: Nat,
    zoom_exp: Nat
  }

type GridCoord is Data:
  GridCoord{
    gx: Nat,
    gy: Nat,
    center_re: Nat,
    center_im: Nat,
    zoom_exp: Nat
  }

def grid_coord_eq(a: GridCoord, b: GridCoord) -> Bool:
  match a b:
    case GridCoord{ax, ay, acr, aci, aze} GridCoord{bx, by, bcr, bci, bze}:
      Bool.and(
        Bool.and(Nat.is_eq(ax, bx), Nat.is_eq(ay, by)),
        Bool.and(Bool.and(Nat.is_eq(acr, bcr), Nat.is_eq(aci, bci)), Nat.is_eq(aze, bze))
      )

def sample_grid(cam: Camera, x: Nat, y: Nat) -> GridCoord:
  match cam:
    case Camera{cr, ci, px, py, ze}:
      GridCoord{Nat.add(px, x), Nat.add(py, y), cr, ci, ze}

def cam_pan_x(cam: Camera, delta: Nat) -> Camera:
  match cam:
    case Camera{cr, ci, px, py, ze}:
      Camera{cr, ci, Nat.add(delta, px), py, ze}

def cam_unpan_x(cam: Camera, delta: Nat) -> Camera:
  match cam:
    case Camera{cr, ci, px, py, ze}:
      Camera{cr, ci, Nat.sub(px, delta), py, ze}

def cam_pan_y(cam: Camera, delta: Nat) -> Camera:
  match cam:
    case Camera{cr, ci, px, py, ze}:
      Camera{cr, ci, px, Nat.add(delta, py), ze}

def cam_unpan_y(cam: Camera, delta: Nat) -> Camera:
  match cam:
    case Camera{cr, ci, px, py, ze}:
      Camera{cr, ci, px, Nat.sub(py, delta), ze}

def camera_required_bits(zoom_exp: Nat) -> Nat:
  Nat.min(Nat.add(368n, Nat.mul(zoom_exp, 4n)), 4096n)

# --- 5D. Riemann Surface Sheet Window Soundness (Compiled to JS) ---

def sheet_window_radius(is_multivalued: Bool, requested_count: Nat) -> Nat:
  match is_multivalued:
    case False{}:
      0n
    case True{}:
      Nat.min(Nat.div(Nat.sub(Nat.max(1n, requested_count), 1n), 2n), 4n)

def sheet_window_count(is_multivalued: Bool, requested_count: Nat) -> Nat:
  Nat.add(Nat.mul(2n, sheet_window_radius(is_multivalued, requested_count)), 1n)

# =====================================================================
# 6. PROJECT-WIDE MONOTONIC NON-REGRESSION & DC PROJECTION (LAW 4)
# =====================================================================

type ReleaseProfile is Data:
  Release{
    min_precision_bits: Nat,
    avg_precision_bits: Nat,
    core_op_speedup: Nat,
    hd_4k_speedup: Nat,
    shader_inlined_stmts: Nat,
    compile_worst_us: Nat,
    smoothness_score: Nat,
    shader_recompiles: Nat,
    panel_quality_score: Nat,
    max_panel_draw_cost: Nat
  }

type UnifiedProfile is Data:
  Unified{
    fallback_paths_count: Nat,
    total_shader_recompiles: Nat,
    stale_worker_commits: Nat,
    max_residual_ulp: Nat,
    contours_frame_us: Nat,
    riemann_frame_us: Nat,
    real_plots_frame_us: Nat,
    manifolds_frame_us: Nat,
    image_warp_frame_us: Nat,
    flow_frame_us: Nat
  }

type ProjectReleaseProfile is Data:
  ProjectRelease{
    dc: ReleaseProfile,
    unified: UnifiedProfile
  }

type ProjectReleaseChain is Data:
  PChainEnd{}
  PChainEdit{cand: ProjectReleaseProfile, rest: ProjectReleaseChain}

def make_release_profile(
  min_precision_bits: Nat,
  avg_precision_bits: Nat,
  core_op_speedup: Nat,
  hd_4k_speedup: Nat,
  shader_inlined_stmts: Nat,
  compile_worst_us: Nat,
  smoothness_score: Nat,
  shader_recompiles: Nat,
  panel_quality_score: Nat,
  max_panel_draw_cost: Nat
) -> ReleaseProfile:
  Release{
    min_precision_bits,
    avg_precision_bits,
    core_op_speedup,
    hd_4k_speedup,
    shader_inlined_stmts,
    compile_worst_us,
    smoothness_score,
    shader_recompiles,
    panel_quality_score,
    max_panel_draw_cost
  }

def make_unified_profile(
  fallback_paths_count: Nat,
  total_shader_recompiles: Nat,
  stale_worker_commits: Nat,
  max_residual_ulp: Nat,
  contours_frame_us: Nat,
  riemann_frame_us: Nat,
  real_plots_frame_us: Nat,
  manifolds_frame_us: Nat,
  image_warp_frame_us: Nat,
  flow_frame_us: Nat
) -> UnifiedProfile:
  Unified{
    fallback_paths_count,
    total_shader_recompiles,
    stale_worker_commits,
    max_residual_ulp,
    contours_frame_us,
    riemann_frame_us,
    real_plots_frame_us,
    manifolds_frame_us,
    image_warp_frame_us,
    flow_frame_us
  }

def make_project_release_profile(dc: ReleaseProfile, unified: UnifiedProfile) -> ProjectReleaseProfile:
  ProjectRelease{dc, unified}

def project_dc(p: ProjectReleaseProfile) -> ReleaseProfile:
  match p:
    case ProjectRelease{dc, unified}:
      dc

def is_non_regressing(prev: ReleaseProfile, next: ReleaseProfile) -> Bool:
  match prev next:
    case Release{p_minb, p_avgb, p_ops, p_hd, p_stmts, p_comp, p_smooth, p_recomp, p_pqual, p_dcost} Release{n_minb, n_avgb, n_ops, n_hd, n_stmts, n_comp, n_smooth, n_recomp, n_pqual, n_dcost}:
      Bool.and(
        Bool.and(
          Bool.and(
            Bool.and(Nat.is_le(p_minb, n_minb), Nat.is_le(p_avgb, n_avgb)),
            Bool.and(Nat.is_le(p_ops, n_ops), Nat.is_le(p_hd, n_hd))
          ),
          Bool.and(
            Bool.and(Nat.is_le(n_stmts, p_stmts), Nat.is_le(n_comp, p_comp)),
            Bool.and(Nat.is_le(p_smooth, n_smooth), Nat.is_le(n_recomp, p_recomp))
          )
        ),
        Bool.and(Nat.is_le(p_pqual, n_pqual), Nat.is_le(n_dcost, p_dcost))
      )

def is_non_regressing_unified(prev: UnifiedProfile, next: UnifiedProfile) -> Bool:
  match prev next:
    case Unified{p_fb, p_rc, p_sw, p_res, p_ct, p_rm, p_rp, p_mn, p_iw, p_fl} Unified{n_fb, n_rc, n_sw, n_res, n_ct, n_rm, n_rp, n_mn, n_iw, n_fl}:
      Bool.and(
        Bool.and(
          Bool.and(
            Bool.and(Nat.is_le(n_fb, p_fb), Nat.is_le(n_rc, p_rc)),
            Bool.and(Nat.is_le(n_sw, p_sw), Nat.is_le(n_res, p_res))
          ),
          Bool.and(
            Bool.and(Nat.is_le(n_ct, p_ct), Nat.is_le(n_rm, p_rm)),
            Bool.and(Nat.is_le(n_rp, p_rp), Nat.is_le(n_mn, p_mn))
          )
        ),
        Bool.and(Nat.is_le(n_iw, p_iw), Nat.is_le(n_fl, p_fl))
      )

def is_non_regressing_project(prev: ProjectReleaseProfile, next: ProjectReleaseProfile) -> Bool:
  match prev next:
    case ProjectRelease{p_dc, p_u} ProjectRelease{n_dc, n_u}:
      Bool.and(is_non_regressing(p_dc, n_dc), is_non_regressing_unified(p_u, n_u))

def release_gate_step(ok: Bool, prev: ReleaseProfile, cand: ReleaseProfile) -> ReleaseProfile:
  match ok:
    case True{}:
      cand
    case False{}:
      prev

def accept_release(+prev: ReleaseProfile, +cand: ReleaseProfile) -> ReleaseProfile:
  release_gate_step(is_non_regressing(prev, cand), prev, cand)

def project_gate_step(ok: Bool, prev: ProjectReleaseProfile, cand: ProjectReleaseProfile) -> ProjectReleaseProfile:
  match ok:
    case True{}:
      cand
    case False{}:
      prev

def accept_project_release(+prev: ProjectReleaseProfile, +cand: ProjectReleaseProfile) -> ProjectReleaseProfile:
  project_gate_step(is_non_regressing_project(prev, cand), prev, cand)

def apply_project_release_chain(chain: ProjectReleaseChain, cur: ProjectReleaseProfile) -> ProjectReleaseProfile:
  match chain:
    case PChainEnd{}:
      cur
    case PChainEdit{cand, rest}:
      apply_project_release_chain(rest, accept_project_release(cur, cand))
