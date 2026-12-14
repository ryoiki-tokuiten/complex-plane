function word_to_u32(w) {
  let x = 0;
  for (let i = 0; w.$ === "WCon"; i++) {
    x |= Number(w.head) << i;
    w = w.tail;
  }
  return x >>> 0;
}

function u32_to_word(x) {
  let w = {$: "WNil"};
  for (let i = 31; i >= 0; i--) {
    w = {$: "WCon", head: ((x >>> i) & 1) === 1, tail: w};
  }
  return w;
}

function cmp_new(a, b) {
  return {$: a < b ? "LT" : a === b ? "EQ" : "GT"};
}

function tup_new(a, b) {
  return {$: "Tuple", fst: a, snd: b};
}

function nat_divmod(a, b) {
  return tup_new(b && Math.trunc(a / b), b ? a % b : a);
}

function nat_chk(n) {
  if (n > 281474976710655) {
    throw "bend: a Nat past the largest immediate 2^48-1";
  }
  return n;
}

function nat_in(n) {
  if (!Number.isInteger(n) || n < 0 || n > 2 ** 53) {
    throw "bend: expected a Nat host number: an integer from 0 to 2^53";
  }
  return n;
}

function f32_show(x) {
  let s = "nan";
  for (let p = 1; x === x && p <= 9 && f32_round(s) !== x; p += 1) {
    s = String(Number(x.toExponential(p - 1)));
  }
  return (Object.is(x, -0) ? "-0" : s).replace("Infinity", "inf");
}

function f32_bits(x) {
  return new Uint32Array(new Float32Array([x]).buffer)[0];
}

function f32_from_bits(u) {
  return new Float32Array(new Uint32Array([u]).buffer)[0];
}

function f32_read(s) {
  const re = /^[\t\n\v\f\r ]*[+-]?((\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?|inf(inity)?|nan)$/i;
  return re.test(s) ? {$: "Some", value: f32_round(
    s.replace(/inf\w*/i, "Infinity"))} : {$: "None"};
}

const f32_round = function f32_round(s) {
  const d = Number(s);
  const a = Math.abs(d);
  const f = Math.fround(a);
  const g = 2 * a - Math.min(f, 2 ** 128);
  if (g === f || Math.fround(g) !== g || g === Infinity) {
    return Math.sign(d) * f;
  }
  let k = 0;
  while (a * 2 ** k % 1 !== 0) {
    k += 1;
  }
  const [, i, r, e] = /(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(s);
  const n = Number(e ?? 0) - r.length;
  const x = BigInt(i + r) * 2n ** BigInt(k) * 10n ** BigInt(Math.max(n, 0));
  const y = BigInt(a * 2 ** k) * 10n ** BigInt(Math.max(-n, 0));
  return Math.sign(d) * (x === y || x > y !== g > f ? f : g);
};

const char_new = function char_new(c) {
  return c < 55296 ? String.fromCharCode(c) : c >= 57344 && c <= 1114111 ? String.fromCodePoint(c) : String.fromCharCode(56320, c >>> 22, c >>> 11 & 2047, c & 2047);
};

function char_len(s, at = 0) {
  const c = s.codePointAt(at);
  return c === 0xDC00 ? 4 : c > 0xFFFF ? 2 : 1;
}

function char_code(s) {
  return s.length < 4 ? s.codePointAt(0)
    : (s.charCodeAt(1) << 22 | s.charCodeAt(2) << 11 | s.charCodeAt(3)) >>> 0;
}

function string_contains(s, p) {
  // A match starts at a Char, not inside a packed U32 code.
  for (let at = 0; at <= s.length; at += char_len(s, at)) {
    if (s.startsWith(p, at)) {
      return true;
    }
  }
  return false;
}

function str_out(s) {
  return s.replace(/\uDC00[^]{3}/gu, "\uFFFD");
}

function str_in(s) {
  return s.replace(/\p{Cs}/gu, "\uFFFD");
}

// Array
// =====

function array_new(d, v, lgs) {
  if (d > 31 - lgs) {
    throw "bend: an array past the deepest block class 31 (depth + log2 words per cell)";
  }
  return Array(2 ** d).fill(v);
}

function array_node(a, b) {
  if (a.length !== b.length) {
    throw "bend: runtime fail-stop";
  }
  return a.concat(b);
}

function array_swap(a, i, v) {
  const old = a[i &= a.length - 1];
  a[i] = v;
  return tup_new(a, old);
}

// Run
// ===

function run_tail(f, x) {
  return {$: "$JMP", f: f.j?.f === f ? f.j : f, x};
}

function run_clo(j) {
  const f = (x) => run_loop(j(x));
  f.j = j;
  j.f = f;
  return f;
}

function run_loop(r) {
  while (r !== null && typeof r === "object" && r.$ === "$JMP") {
    r = r.f(r.x);
  }
  return r;
}

function run_lib(f, n) {
  return (...a) => a.length < n ? run_lib((...b) => f(...a, ...b), n - a.length)
    : run_loop(f(...a));
}

// Effect
// ======

const $0eff = Object.create(null);
const io_file_append = new Set();

function io_eff(k, run) {
  if (arguments.length > 2) {
    throw new Error("bend: " + k + " takes no need: an effect that waits parks itself");
  }
  if (k in $0eff) {
    throw new Error("bend: two effects register " + k);
  }
  $0eff[k] = run;
}
// Program
// =======

function $constitutional_law_count() {
  return 4;
}

function $max_constitutional_laws() {
  return 4;
}

function $profile_of_mode(_m_0) {
  if (_m_0.$ === "ModeDC") {
    return {$: "ProfDC"};
  } else if (_m_0.$ === "ModeContour2D") {
    return {$: "ProfField"};
  } else if (_m_0.$ === "ModeRiemann3D") {
    return {$: "ProfField"};
  } else if (_m_0.$ === "ModeRealPlots") {
    return {$: "ProfField"};
  } else if (_m_0.$ === "ModeManifolds3D") {
    return {$: "ProfField"};
  } else if (_m_0.$ === "ModeImageWarp") {
    return {$: "ProfField"};
  } else if (_m_0.$ === "ModeVectorField") {
    return {$: "ProfPointFlow"};
  } else if (_m_0.$ === "ModeParticles") {
    return {$: "ProfPointFlow"};
  } else if (_m_0.$ === "ModeStreamlines") {
    return {$: "ProfPointFlow"};
  } else if (_m_0.$ === "ModeCurves") {
    return {$: "ProfCpuPrepared"};
  } else if (_m_0.$ === "ModeAnalysis") {
    return {$: "ProfCpuPrepared"};
  } else {
    return {$: "ProfSignal"};
  }
}

function $profile_fallback_count(_p_0) {
  if (_p_0.$ === "ProfDC") {
    return 0;
  } else if (_p_0.$ === "ProfField") {
    return 0;
  } else if (_p_0.$ === "ProfPointFlow") {
    return 0;
  } else if (_p_0.$ === "ProfCpuPrepared") {
    return 0;
  } else {
    return 0;
  }
}

function $profile_edit_recompiles(_p_0) {
  if (_p_0.$ === "ProfDC") {
    return 0;
  } else if (_p_0.$ === "ProfField") {
    return 0;
  } else if (_p_0.$ === "ProfPointFlow") {
    return 0;
  } else if (_p_0.$ === "ProfCpuPrepared") {
    return 0;
  } else {
    return 0;
  }
}

function $mode_fallback_count(_m_0) {
  return $profile_fallback_count($$profile_of_mode(_m_0));
}

function $mode_edit_recompiles(_m_0) {
  return $profile_edit_recompiles($$profile_of_mode(_m_0));
}

function $eval_ir(_ir_0) {
  if (_ir_0.$ === "IRVarZ") {
    return {$: "SVarZ"};
  } else if (_ir_0.$ === "IRVarC") {
    return {$: "SVarC"};
  } else if (_ir_0.$ === "IRVarX") {
    return {$: "SVarX"};
  } else if (_ir_0.$ === "IRVarY") {
    return {$: "SVarY"};
  } else if (_ir_0.$ === "IRSeqSlot") {
    const _slot_0 = _ir_0["slot"];
    return {$: "SSeq", "slot": _slot_0};
  } else if (_ir_0.$ === "IRConst") {
    const _cid_0 = _ir_0["cid"];
    return {$: "SConst", "cid": _cid_0};
  } else if (_ir_0.$ === "IRUn") {
    const _op_0 = _ir_0["op"];
    const _arg_0 = _ir_0["arg"];
    return {$: "SUn", "op": _op_0, "arg": $$eval_ir(_arg_0)};
  } else {
    const _op_1 = _ir_0["op"];
    const _lhs_0 = _ir_0["lhs"];
    const _rhs_0 = _ir_0["rhs"];
    return {$: "SBin", "op": _op_1, "lhs": $$eval_ir(_lhs_0), "rhs": $$eval_ir(_rhs_0)};
  }
}

function $compile_ir_acc($0, $1) {
  for (;;) {
    {
      const _ir_0 = $0;
      const _cont_0 = $1;
      if (_ir_0.$ === "IRVarZ") {
        return {$: "BCCons", "hd": {$: "BCPushZ"}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRVarC") {
        return {$: "BCCons", "hd": {$: "BCPushC"}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRVarX") {
        return {$: "BCCons", "hd": {$: "BCPushX"}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRVarY") {
        return {$: "BCCons", "hd": {$: "BCPushY"}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRSeqSlot") {
        const _slot_0 = _ir_0["slot"];
        return {$: "BCCons", "hd": {$: "BCPushSeq", "slot": _slot_0}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRConst") {
        const _cid_0 = _ir_0["cid"];
        return {$: "BCCons", "hd": {$: "BCPushConst", "cid": _cid_0}, "tl": _cont_0};
      } else if (_ir_0.$ === "IRUn") {
        const _op_0 = _ir_0["op"];
        const _arg_0 = _ir_0["arg"];
        $0 = _arg_0;
        $1 = {$: "BCCons", "hd": {$: "BCUn", "op": _op_0}, "tl": _cont_0};
        continue;
      } else {
        const _op_1 = _ir_0["op"];
        const _lhs_0 = _ir_0["lhs"];
        const _rhs_0 = _ir_0["rhs"];
        $0 = _lhs_0;
        $1 = $$compile_ir_acc(_rhs_0, {$: "BCCons", "hd": {$: "BCBin", "op": _op_1}, "tl": _cont_0});
        continue;
      }
    }
  }
}

function $compile_ir(_ir_0) {
  return $compile_ir_acc(_ir_0, {$: "BCEnd"});
}

function $eval_bc($0, $1) {
  for (;;) {
    {
      const _prog_0 = $0;
      const _st_0 = $1;
      if (_prog_0.$ === "BCEnd") {
        return _st_0;
      } else {
        const _t_0 = _prog_0["hd"];
        if (_t_0.$ === "BCPushZ") {
          const _tl_0 = _prog_0["tl"];
          $0 = _tl_0;
          $1 = {$: "SPush", "top": {$: "SVarZ"}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCPushC") {
          const _tl_1 = _prog_0["tl"];
          $0 = _tl_1;
          $1 = {$: "SPush", "top": {$: "SVarC"}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCPushX") {
          const _tl_2 = _prog_0["tl"];
          $0 = _tl_2;
          $1 = {$: "SPush", "top": {$: "SVarX"}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCPushY") {
          const _tl_3 = _prog_0["tl"];
          $0 = _tl_3;
          $1 = {$: "SPush", "top": {$: "SVarY"}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCPushSeq") {
          const _slot_0 = _t_0["slot"];
          const _tl_4 = _prog_0["tl"];
          $0 = _tl_4;
          $1 = {$: "SPush", "top": {$: "SSeq", "slot": _slot_0}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCPushConst") {
          const _cid_0 = _t_0["cid"];
          const _tl_5 = _prog_0["tl"];
          $0 = _tl_5;
          $1 = {$: "SPush", "top": {$: "SConst", "cid": _cid_0}, "rest": _st_0};
          continue;
        } else if (_t_0.$ === "BCUn") {
          const _op_0 = _t_0["op"];
          const _tl_6 = _prog_0["tl"];
          if (_st_0.$ === "SEmpty") {
            $0 = _tl_6;
            $1 = {$: "SPush", "top": {$: "SUn", "op": _op_0, "arg": {$: "SZero"}}, "rest": {$: "SEmpty"}};
            continue;
          } else {
            const _a_0 = _st_0["top"];
            const _rest_0 = _st_0["rest"];
            $0 = _tl_6;
            $1 = {$: "SPush", "top": {$: "SUn", "op": _op_0, "arg": _a_0}, "rest": _rest_0};
            continue;
          }
        } else {
          const _op_1 = _t_0["op"];
          const _tl_7 = _prog_0["tl"];
          if (_st_0.$ === "SEmpty") {
            $0 = _tl_7;
            $1 = {$: "SPush", "top": {$: "SBin", "op": _op_1, "lhs": {$: "SZero"}, "rhs": {$: "SZero"}}, "rest": {$: "SEmpty"}};
            continue;
          } else {
            const _b_0 = _st_0["top"];
            const _t_1 = _st_0["rest"];
            if (_t_1.$ === "SEmpty") {
              $0 = _tl_7;
              $1 = {$: "SPush", "top": {$: "SBin", "op": _op_1, "lhs": {$: "SZero"}, "rhs": _b_0}, "rest": {$: "SEmpty"}};
              continue;
            } else {
              const _a_1 = _t_1["top"];
              const _rest2_0 = _t_1["rest"];
              $0 = _tl_7;
              $1 = {$: "SPush", "top": {$: "SBin", "op": _op_1, "lhs": _a_1, "rhs": _b_0}, "rest": _rest2_0};
              continue;
            }
          }
        }
      }
    }
  }
}

function $advance(_steps_0, _s_0) {
  if (_steps_0 == 0) {
    return _s_0;
  } else {
    const _p_0 = (_steps_0 - 1);
    return {$: "RecStep", "prev": $$advance(_p_0, _s_0)};
  }
}

function $run_fbo_passes(_passes_0, _batch_size_0, _s_0) {
  if (_passes_0 == 0) {
    return _s_0;
  } else {
    const _p_0 = (_passes_0 - 1);
    return $advance(_batch_size_0, $$run_fbo_passes(_p_0, _batch_size_0, _s_0));
  }
}

function $seq_append(_xs_0, _ys_0) {
  if (_xs_0.$ === "SeqNil") {
    return _ys_0;
  } else {
    const _hd_0 = _xs_0["hd"];
    const _tl_0 = _xs_0["tl"];
    return {$: "SeqCons", "hd": _hd_0, "tl": $$seq_append(_tl_0, _ys_0)};
  }
}

function $apply_tag($0, $1) {
  for (;;) {
    {
      const _tag_0 = $0;
      const _v_0 = $1;
      if (_tag_0.$ === "TagLeaf") {
        const _id_0 = _tag_0["id"];
        return {$: "TApp", "op_id": _id_0, "arg": _v_0};
      } else {
        const _outer_0 = _tag_0["outer"];
        const _inner_0 = _tag_0["inner"];
        $0 = _outer_0;
        $1 = $$apply_tag(_inner_0, _v_0);
        continue;
      }
    }
  }
}

function $seq_map_tag(_tag_0, _xs_0) {
  if (_xs_0.$ === "SeqNil") {
    return {$: "SeqNil"};
  } else {
    const _hd_0 = _xs_0["hd"];
    const _tl_0 = _xs_0["tl"];
    return {$: "SeqCons", "hd": $$apply_tag(_tag_0, _hd_0), "tl": $$seq_map_tag(_tag_0, _tl_0)};
  }
}

function $seq_flatten(_xss_0) {
  if (_xss_0.$ === "SeqNil") {
    return {$: "SeqNil"};
  } else {
    const _hd_0 = _xss_0["hd"];
    const _tl_0 = _xss_0["tl"];
    return $seq_append(_hd_0, $$seq_flatten(_tl_0));
  }
}

function $gpu_fence_start() {
  return {$: "FenceIdle"};
}

function $f_ev_submit(_job_id_0) {
  return {$: "EvSubmit", "job_id": _job_id_0};
}

function $f_ev_poll_done() {
  return {$: "EvPollDone"};
}

function $f_ev_poll_busy() {
  return {$: "EvPollBusy"};
}

function $f_ev_preempt() {
  return {$: "EvPreempt"};
}

function $gpu_fence_inflight(_st_0) {
  if (_st_0.$ === "FenceIdle") {
    return 0;
  } else {
    return 1;
  }
}

function $gpu_fence_step(_st_0, _ev_0) {
  if (_st_0.$ === "FenceIdle") {
    if (_ev_0.$ === "EvSubmit") {
      const _job_id_0 = _ev_0["job_id"];
      return {$: "FenceInflight", "job_id": _job_id_0};
    } else if (_ev_0.$ === "EvPollDone") {
      return {$: "FenceIdle"};
    } else if (_ev_0.$ === "EvPollBusy") {
      return {$: "FenceIdle"};
    } else {
      return {$: "FenceIdle"};
    }
  } else {
    const _cur_0 = _st_0["job_id"];
    if (_ev_0.$ === "EvSubmit") {
      return {$: "FenceInflight", "job_id": _cur_0};
    } else if (_ev_0.$ === "EvPollDone") {
      return {$: "FenceIdle"};
    } else if (_ev_0.$ === "EvPollBusy") {
      return {$: "FenceInflight", "job_id": _cur_0};
    } else {
      return {$: "FenceIdle"};
    }
  }
}

function $gpu_fence_run($0, $1) {
  for (;;) {
    {
      const _evs_0 = $0;
      const _st_0 = $1;
      if (_evs_0.$ === "SeqNil") {
        return _st_0;
      } else {
        const _ev_0 = _evs_0["hd"];
        const _rest_0 = _evs_0["tl"];
        $0 = _rest_0;
        $1 = $$gpu_fence_step(_st_0, _ev_0);
        continue;
      }
    }
  }
}

function $live_ui_has_display(_st_0) {
  const _hd_0 = _st_0["has_display"];
  return _hd_0;
}

function $live_ui_total_steps(_mode_0, _chain_enabled_0, _chain_count_0) {
  if (!_chain_enabled_0) {
    return 1;
  } else {
    return (1 > _chain_count_0 ? 1 : _chain_count_0);
  }
}

function $live_ui_is_recurrence(_mode_0, _chain_enabled_0) {
  if (_mode_0 == 0) {
    if (!_chain_enabled_0) {
      return 0;
    } else {
      return 0;
    }
  } else if (_mode_0 == 1) {
    if (!_chain_enabled_0) {
      return 0;
    } else {
      return 1;
    }
  } else {
    if (!_chain_enabled_0) {
      return 0;
    } else {
      return 2;
    }
  }
}

function $live_ui_start() {
  return {$: "LiveUIState", "mode": 0, "chain_enabled": false, "chain_count": 1, "read_idx": 0, "has_display": false, "need_seed_pass": true, "remaining_steps": 1, "completed_steps": 0, "active_total_steps": 1, "dirty_display": true};
}

function $live_ui_preempt(_st_0) {
  const _mode_0 = _st_0["mode"];
  const _ce_0 = _st_0["chain_enabled"];
  const _cc_0 = _st_0["chain_count"];
  const _ri_0 = _st_0["read_idx"];
  const _hd_0 = _st_0["has_display"];
  const _dd_0 = _st_0["dirty_display"];
  const _total_0 = $$live_ui_total_steps(_mode_0, _ce_0, _cc_0);
  return {$: "LiveUIState", "mode": _mode_0, "chain_enabled": _ce_0, "chain_count": _cc_0, "read_idx": _ri_0, "has_display": _hd_0, "need_seed_pass": true, "remaining_steps": _total_0, "completed_steps": 0, "active_total_steps": _total_0, "dirty_display": (_hd_0 || _dd_0)};
}

function $flip_bit(_b_0) {
  return TAB_0[Math.min(_b_0, 1)];
}

function $live_ui_step_batch(_st_0, _batch_cap_0) {
  const _mode_0 = _st_0["mode"];
  const _ce_0 = _st_0["chain_enabled"];
  const _cc_0 = _st_0["chain_count"];
  const _ri_0 = _st_0["read_idx"];
  const _hd_0 = _st_0["has_display"];
  const _t_0 = _st_0["remaining_steps"];
  if (_t_0 == 0) {
    const _comp_0 = _st_0["completed_steps"];
    const _tot_0 = _st_0["active_total_steps"];
    const _dd_0 = _st_0["dirty_display"];
    return {$: "LiveUIState", "mode": _mode_0, "chain_enabled": _ce_0, "chain_count": _cc_0, "read_idx": _ri_0, "has_display": _hd_0, "need_seed_pass": false, "remaining_steps": 0, "completed_steps": _comp_0, "active_total_steps": _tot_0, "dirty_display": _dd_0};
  } else {
    const _comp_1 = _st_0["completed_steps"];
    const _tot_1 = _st_0["active_total_steps"];
    const _dd_1 = _st_0["dirty_display"];
    const _x_0 = (1 > _batch_cap_0 ? 1 : _batch_cap_0);
    const _step_0 = (_t_0 < _x_0 ? _t_0 : _x_0);
    const _rem2_0 = (_t_0 < _step_0 ? 0 : _t_0 - _step_0);
    const _comp2_0 = nat_chk(_comp_1 + _step_0);
    const _done_0 = $$Nat_is_eq(_rem2_0, 0);
    const _ri2_0 = $$flip_bit(_ri_0);
    const _x_1 = (_hd_0 || _dd_1);
    return {$: "LiveUIState", "mode": _mode_0, "chain_enabled": _ce_0, "chain_count": _cc_0, "read_idx": _ri2_0, "has_display": (_done_0 || _hd_0), "need_seed_pass": false, "remaining_steps": _rem2_0, "completed_steps": _comp2_0, "active_total_steps": _tot_1, "dirty_display": (_done_0 || _x_1)};
  }
}

function $live_ui_must_present(_did_gl_work_0, _st_0) {
  const _hd_0 = _st_0["has_display"];
  const _dd_0 = _st_0["dirty_display"];
  return $Bool_and(_hd_0, (_did_gl_work_0 || _dd_0));
}

function $fbo_present_on_completion(_remaining_0, _candidate_0, _previous_0) {
  if (_remaining_0 == 0) {
    return _candidate_0;
  } else {
    return _previous_0;
  }
}

function $ssaa_effective_tex_cap() {
  return (8192 );
}

function $max_frame_wait_us() {
  return (8333 );
}

function $max_safe_inlined_stmts() {
  return (24000 );
}

function $live_ui_certified_batch_cap_fast(_tier_0) {
  return TAB_1[Math.min(_tier_0, 2)];
}

function $live_ui_certified_batch_cap_heavy(_tier_0) {
  return TAB_2[Math.min(_tier_0, 2)];
}

function $live_ui_certified_batch_cap(_frames_0, _op_cost_class_0, _tier_0) {
  if (_op_cost_class_0 == 0) {
    return $live_ui_certified_batch_cap_fast(_tier_0);
  } else {
    return $live_ui_certified_batch_cap_heavy(_tier_0);
  }
}

function $worker_ch_start() {
  return {$: "WChan", "gen": 0, "has_inflight": false, "inflight_gen": 0, "has_pending": false, "pending_gen": 0, "committed_gen": 0};
}

function $w_ev_query_new() {
  return {$: "WQueryNew"};
}

function $w_ev_cache_hit() {
  return {$: "WQueryCacheHit"};
}

function $w_ev_cancel() {
  return {$: "WCancel"};
}

function $w_ev_complete(_job_gen_0) {
  return {$: "WComplete", "job_gen": _job_gen_0};
}

function $w_ev_preempt() {
  return {$: "WPreemptDispatch"};
}

function $worker_ch_inflight_count(_st_0) {
  const _t_0 = _st_0["has_inflight"];
  if (!_t_0) {
    return 0;
  } else {
    return 1;
  }
}

function $worker_ch_accepts_completion(_st_0, _job_gen_0) {
  const _gen_0 = _st_0["gen"];
  const _has_if_0 = _st_0["has_inflight"];
  const _if_gen_0 = _st_0["inflight_gen"];
  return $Bool_and(_has_if_0, $$Bool_and($$Nat_is_eq(_job_gen_0, _if_gen_0), $$Nat_is_eq(_job_gen_0, _gen_0)));
}

function $worker_ch_commit_step(_accept_0, _gen_0, _has_p_0, _p_gen_0, _comm_0, _job_gen_0) {
  if (_accept_0) {
    if (_has_p_0) {
      return {$: "WChan", "gen": _gen_0, "has_inflight": true, "inflight_gen": _p_gen_0, "has_pending": false, "pending_gen": 0, "committed_gen": _job_gen_0};
    } else {
      return {$: "WChan", "gen": _gen_0, "has_inflight": false, "inflight_gen": 0, "has_pending": false, "pending_gen": 0, "committed_gen": _job_gen_0};
    }
  } else {
    if (_has_p_0) {
      return {$: "WChan", "gen": _gen_0, "has_inflight": true, "inflight_gen": _p_gen_0, "has_pending": false, "pending_gen": 0, "committed_gen": _comm_0};
    } else {
      return {$: "WChan", "gen": _gen_0, "has_inflight": false, "inflight_gen": 0, "has_pending": false, "pending_gen": 0, "committed_gen": _comm_0};
    }
  }
}

function $worker_ch_step_ev(_ev_0, _st_0) {
  if (_ev_0.$ === "WQueryNew") {
    const _gen_0 = _st_0["gen"];
    const _t_0 = _st_0["has_inflight"];
    if (!_t_0) {
      const _comm_0 = _st_0["committed_gen"];
      return {$: "WChan", "gen": nat_chk(_gen_0 + 1), "has_inflight": true, "inflight_gen": nat_chk(_gen_0 + 1), "has_pending": false, "pending_gen": 0, "committed_gen": _comm_0};
    } else {
      const _if_gen_1 = _st_0["inflight_gen"];
      const _comm_1 = _st_0["committed_gen"];
      return {$: "WChan", "gen": nat_chk(_gen_0 + 1), "has_inflight": true, "inflight_gen": _if_gen_1, "has_pending": true, "pending_gen": nat_chk(_gen_0 + 1), "committed_gen": _comm_1};
    }
  } else if (_ev_0.$ === "WQueryCacheHit") {
    const _gen_1 = _st_0["gen"];
    const _has_if_0 = _st_0["has_inflight"];
    const _if_gen_2 = _st_0["inflight_gen"];
    return {$: "WChan", "gen": nat_chk(_gen_1 + 1), "has_inflight": _has_if_0, "inflight_gen": _if_gen_2, "has_pending": false, "pending_gen": 0, "committed_gen": nat_chk(_gen_1 + 1)};
  } else if (_ev_0.$ === "WCancel") {
    const _gen_2 = _st_0["gen"];
    const _comm_3 = _st_0["committed_gen"];
    return {$: "WChan", "gen": nat_chk(_gen_2 + 1), "has_inflight": false, "inflight_gen": 0, "has_pending": false, "pending_gen": 0, "committed_gen": _comm_3};
  } else if (_ev_0.$ === "WComplete") {
    const _job_gen_0 = _ev_0["job_gen"];
    const _gen_3 = _st_0["gen"];
    const _has_if_2 = _st_0["has_inflight"];
    const _if_gen_4 = _st_0["inflight_gen"];
    const _has_p_4 = _st_0["has_pending"];
    const _p_gen_4 = _st_0["pending_gen"];
    const _comm_4 = _st_0["committed_gen"];
    return $worker_ch_commit_step($$worker_ch_accepts_completion({$: "WChan", "gen": _gen_3, "has_inflight": _has_if_2, "inflight_gen": _if_gen_4, "has_pending": _has_p_4, "pending_gen": _p_gen_4, "committed_gen": _comm_4}, _job_gen_0), _gen_3, _has_p_4, _p_gen_4, _comm_4, _job_gen_0);
  } else {
    const _gen_4 = _st_0["gen"];
    const _t_1 = _st_0["has_pending"];
    if (_t_1) {
      const _p_gen_5 = _st_0["pending_gen"];
      const _comm_5 = _st_0["committed_gen"];
      return {$: "WChan", "gen": _gen_4, "has_inflight": true, "inflight_gen": _p_gen_5, "has_pending": false, "pending_gen": 0, "committed_gen": _comm_5};
    } else {
      const _comm_6 = _st_0["committed_gen"];
      return {$: "WChan", "gen": _gen_4, "has_inflight": false, "inflight_gen": 0, "has_pending": false, "pending_gen": 0, "committed_gen": _comm_6};
    }
  }
}

function $worker_ch_step(_st_0, _ev_0) {
  return $worker_ch_step_ev(_ev_0, _st_0);
}

function $worker_ch_committed_gen(_st_0) {
  const _comm_0 = _st_0["committed_gen"];
  return _comm_0;
}

function $worker_ch_run($0, $1) {
  for (;;) {
    {
      const _evs_0 = $0;
      const _st_0 = $1;
      if (_evs_0.$ === "SeqNil") {
        return _st_0;
      } else {
        const _ev_0 = _evs_0["hd"];
        const _rest_0 = _evs_0["tl"];
        $0 = _rest_0;
        $1 = $$worker_ch_step(_st_0, _ev_0);
        continue;
      }
    }
  }
}

function $quality_set_interacting(_q_0, _interacting_0) {
  const _pt_0 = _q_0["precision_tier"];
  const _ss_0 = _q_0["ssaa_scale"];
  const _cap_0 = _q_0["tex_cap"];
  return {$: "QualityIn", "precision_tier": _pt_0, "ssaa_scale": _ss_0, "tex_cap": _cap_0, "is_interacting": _interacting_0};
}

function $project_render_quality(_q_0) {
  const _pt_0 = _q_0["precision_tier"];
  const _ss_0 = _q_0["ssaa_scale"];
  const _cap_0 = _q_0["tex_cap"];
  return {$: "QualityCert", "precision_tier": _pt_0, "ssaa_scale": _ss_0, "tex_cap": _cap_0};
}

function $err_step(_lip_0, _prev_err_0, _delta_0) {
  const _x_0 = nat_chk(_lip_0 * _prev_err_0);
  return nat_chk(_x_0 + _delta_0);
}

function $err_chain(_steps_0, _lip_0, _delta_0, _e0_0) {
  if (_steps_0 == 0) {
    return _e0_0;
  } else {
    const _p_0 = (_steps_0 - 1);
    return $err_step(_lip_0, $$err_chain(_p_0, _lip_0, _delta_0, _e0_0), _delta_0);
  }
}

function $certified_tier_from_48(_le48_0) {
  if (_le48_0) {
    return 1;
  } else {
    return 2;
  }
}

function $certified_tier_from_24(_le24_0, _req_bits_0) {
  if (_le24_0) {
    return 0;
  } else {
    return $certified_tier_from_48($$Nat_is_le(_req_bits_0, 48));
  }
}

function $certified_precision_tier(_req_bits_0) {
  return $certified_tier_from_24($$Nat_is_le(_req_bits_0, 24), _req_bits_0);
}

function $tier_mantissa_bits(_tier_0) {
  return TAB_3[Math.min(_tier_0, 2)];
}

function $tier_word_cost(_tier_0) {
  return TAB_4[Math.min(_tier_0, 2)];
}

function $qs96_unconditional_cost() {
  return 16;
}

function $grid_coord_eq(_a_0, _b_0) {
  const _ax_0 = _a_0["gx"];
  const _ay_0 = _a_0["gy"];
  const _acr_0 = _a_0["center_re"];
  const _aci_0 = _a_0["center_im"];
  const _aze_0 = _a_0["zoom_exp"];
  const _bx_0 = _b_0["gx"];
  const _by_0 = _b_0["gy"];
  const _bcr_0 = _b_0["center_re"];
  const _bci_0 = _b_0["center_im"];
  const _bze_0 = _b_0["zoom_exp"];
  return $Bool_and($$Bool_and($$Nat_is_eq(_ax_0, _bx_0), $$Nat_is_eq(_ay_0, _by_0)), $$Bool_and($$Bool_and($$Nat_is_eq(_acr_0, _bcr_0), $$Nat_is_eq(_aci_0, _bci_0)), $$Nat_is_eq(_aze_0, _bze_0)));
}

function $sample_grid(_cam_0, _x_0, _y_0) {
  const _cr_0 = _cam_0["center_re"];
  const _ci_0 = _cam_0["center_im"];
  const _px_0 = _cam_0["pan_x"];
  const _py_0 = _cam_0["pan_y"];
  const _ze_0 = _cam_0["zoom_exp"];
  return {$: "GridCoord", "gx": nat_chk(_px_0 + _x_0), "gy": nat_chk(_py_0 + _y_0), "center_re": _cr_0, "center_im": _ci_0, "zoom_exp": _ze_0};
}

function $cam_pan_x(_cam_0, _delta_0) {
  const _cr_0 = _cam_0["center_re"];
  const _ci_0 = _cam_0["center_im"];
  const _px_0 = _cam_0["pan_x"];
  const _py_0 = _cam_0["pan_y"];
  const _ze_0 = _cam_0["zoom_exp"];
  return {$: "Camera", "center_re": _cr_0, "center_im": _ci_0, "pan_x": nat_chk(_delta_0 + _px_0), "pan_y": _py_0, "zoom_exp": _ze_0};
}

function $cam_unpan_x(_cam_0, _delta_0) {
  const _cr_0 = _cam_0["center_re"];
  const _ci_0 = _cam_0["center_im"];
  const _px_0 = _cam_0["pan_x"];
  const _py_0 = _cam_0["pan_y"];
  const _ze_0 = _cam_0["zoom_exp"];
  return {$: "Camera", "center_re": _cr_0, "center_im": _ci_0, "pan_x": (_px_0 < _delta_0 ? 0 : _px_0 - _delta_0), "pan_y": _py_0, "zoom_exp": _ze_0};
}

function $cam_pan_y(_cam_0, _delta_0) {
  const _cr_0 = _cam_0["center_re"];
  const _ci_0 = _cam_0["center_im"];
  const _px_0 = _cam_0["pan_x"];
  const _py_0 = _cam_0["pan_y"];
  const _ze_0 = _cam_0["zoom_exp"];
  return {$: "Camera", "center_re": _cr_0, "center_im": _ci_0, "pan_x": _px_0, "pan_y": nat_chk(_delta_0 + _py_0), "zoom_exp": _ze_0};
}

function $cam_unpan_y(_cam_0, _delta_0) {
  const _cr_0 = _cam_0["center_re"];
  const _ci_0 = _cam_0["center_im"];
  const _px_0 = _cam_0["pan_x"];
  const _py_0 = _cam_0["pan_y"];
  const _ze_0 = _cam_0["zoom_exp"];
  return {$: "Camera", "center_re": _cr_0, "center_im": _ci_0, "pan_x": _px_0, "pan_y": (_py_0 < _delta_0 ? 0 : _py_0 - _delta_0), "zoom_exp": _ze_0};
}

function $camera_required_bits(_zoom_exp_0) {
  const _x_0 = (368 );
  const _x_1 = nat_chk(_zoom_exp_0 * 4);
  const _x_2 = nat_chk(_x_0 + _x_1);
  const _x_3 = (4096 );
  return (_x_2 < _x_3 ? _x_2 : _x_3);
}

function $sheet_window_radius(_is_multivalued_0, _requested_count_0) {
  if (!_is_multivalued_0) {
    return 0;
  } else {
    const _x_0 = (1 > _requested_count_0 ? 1 : _requested_count_0);
    const _x_1 = $$Nat_div((_x_0 < 1 ? 0 : _x_0 - 1), 2);
    return (_x_1 < 4 ? _x_1 : 4);
  }
}

function $sheet_window_count(_is_multivalued_0, _requested_count_0) {
  const _x_0 = $$sheet_window_radius(_is_multivalued_0, _requested_count_0);
  const _x_1 = nat_chk(2 * _x_0);
  return nat_chk(_x_1 + 1);
}

function $make_release_profile(_min_precision_bits_0, _avg_precision_bits_0, _core_op_speedup_0, _hd_4k_speedup_0, _shader_inlined_stmts_0, _compile_worst_us_0, _smoothness_score_0, _shader_recompiles_0, _panel_quality_score_0, _max_panel_draw_cost_0) {
  return {$: "Release", "min_precision_bits": _min_precision_bits_0, "avg_precision_bits": _avg_precision_bits_0, "core_op_speedup": _core_op_speedup_0, "hd_4k_speedup": _hd_4k_speedup_0, "shader_inlined_stmts": _shader_inlined_stmts_0, "compile_worst_us": _compile_worst_us_0, "smoothness_score": _smoothness_score_0, "shader_recompiles": _shader_recompiles_0, "panel_quality_score": _panel_quality_score_0, "max_panel_draw_cost": _max_panel_draw_cost_0};
}

function $make_unified_profile(_fallback_paths_count_0, _total_shader_recompiles_0, _stale_worker_commits_0, _max_residual_ulp_0, _contours_frame_us_0, _riemann_frame_us_0, _real_plots_frame_us_0, _manifolds_frame_us_0, _image_warp_frame_us_0, _flow_frame_us_0) {
  return {$: "Unified", "fallback_paths_count": _fallback_paths_count_0, "total_shader_recompiles": _total_shader_recompiles_0, "stale_worker_commits": _stale_worker_commits_0, "max_residual_ulp": _max_residual_ulp_0, "contours_frame_us": _contours_frame_us_0, "riemann_frame_us": _riemann_frame_us_0, "real_plots_frame_us": _real_plots_frame_us_0, "manifolds_frame_us": _manifolds_frame_us_0, "image_warp_frame_us": _image_warp_frame_us_0, "flow_frame_us": _flow_frame_us_0};
}

function $make_project_release_profile(_dc_0, _unified_0) {
  return {$: "ProjectRelease", "dc": _dc_0, "unified": _unified_0};
}

function $project_dc(_p_0) {
  const _dc_0 = _p_0["dc"];
  return _dc_0;
}

function $is_non_regressing(_prev_0, _next_0) {
  const _p_minb_0 = _prev_0["min_precision_bits"];
  const _p_avgb_0 = _prev_0["avg_precision_bits"];
  const _p_ops_0 = _prev_0["core_op_speedup"];
  const _p_hd_0 = _prev_0["hd_4k_speedup"];
  const _p_stmts_0 = _prev_0["shader_inlined_stmts"];
  const _p_comp_0 = _prev_0["compile_worst_us"];
  const _p_smooth_0 = _prev_0["smoothness_score"];
  const _p_recomp_0 = _prev_0["shader_recompiles"];
  const _p_pqual_0 = _prev_0["panel_quality_score"];
  const _p_dcost_0 = _prev_0["max_panel_draw_cost"];
  const _n_minb_0 = _next_0["min_precision_bits"];
  const _n_avgb_0 = _next_0["avg_precision_bits"];
  const _n_ops_0 = _next_0["core_op_speedup"];
  const _n_hd_0 = _next_0["hd_4k_speedup"];
  const _n_stmts_0 = _next_0["shader_inlined_stmts"];
  const _n_comp_0 = _next_0["compile_worst_us"];
  const _n_smooth_0 = _next_0["smoothness_score"];
  const _n_recomp_0 = _next_0["shader_recompiles"];
  const _n_pqual_0 = _next_0["panel_quality_score"];
  const _n_dcost_0 = _next_0["max_panel_draw_cost"];
  return $Bool_and($$Bool_and($$Bool_and($$Bool_and($$Nat_is_le(_p_minb_0, _n_minb_0), $$Nat_is_le(_p_avgb_0, _n_avgb_0)), $$Bool_and($$Nat_is_le(_p_ops_0, _n_ops_0), $$Nat_is_le(_p_hd_0, _n_hd_0))), $$Bool_and($$Bool_and($$Nat_is_le(_n_stmts_0, _p_stmts_0), $$Nat_is_le(_n_comp_0, _p_comp_0)), $$Bool_and($$Nat_is_le(_p_smooth_0, _n_smooth_0), $$Nat_is_le(_n_recomp_0, _p_recomp_0)))), $$Bool_and($$Nat_is_le(_p_pqual_0, _n_pqual_0), $$Nat_is_le(_n_dcost_0, _p_dcost_0)));
}

function $is_non_regressing_unified(_prev_0, _next_0) {
  const _p_fb_0 = _prev_0["fallback_paths_count"];
  const _p_rc_0 = _prev_0["total_shader_recompiles"];
  const _p_sw_0 = _prev_0["stale_worker_commits"];
  const _p_res_0 = _prev_0["max_residual_ulp"];
  const _p_ct_0 = _prev_0["contours_frame_us"];
  const _p_rm_0 = _prev_0["riemann_frame_us"];
  const _p_rp_0 = _prev_0["real_plots_frame_us"];
  const _p_mn_0 = _prev_0["manifolds_frame_us"];
  const _p_iw_0 = _prev_0["image_warp_frame_us"];
  const _p_fl_0 = _prev_0["flow_frame_us"];
  const _n_fb_0 = _next_0["fallback_paths_count"];
  const _n_rc_0 = _next_0["total_shader_recompiles"];
  const _n_sw_0 = _next_0["stale_worker_commits"];
  const _n_res_0 = _next_0["max_residual_ulp"];
  const _n_ct_0 = _next_0["contours_frame_us"];
  const _n_rm_0 = _next_0["riemann_frame_us"];
  const _n_rp_0 = _next_0["real_plots_frame_us"];
  const _n_mn_0 = _next_0["manifolds_frame_us"];
  const _n_iw_0 = _next_0["image_warp_frame_us"];
  const _n_fl_0 = _next_0["flow_frame_us"];
  return $Bool_and($$Bool_and($$Bool_and($$Bool_and($$Nat_is_le(_n_fb_0, _p_fb_0), $$Nat_is_le(_n_rc_0, _p_rc_0)), $$Bool_and($$Nat_is_le(_n_sw_0, _p_sw_0), $$Nat_is_le(_n_res_0, _p_res_0))), $$Bool_and($$Bool_and($$Nat_is_le(_n_ct_0, _p_ct_0), $$Nat_is_le(_n_rm_0, _p_rm_0)), $$Bool_and($$Nat_is_le(_n_rp_0, _p_rp_0), $$Nat_is_le(_n_mn_0, _p_mn_0)))), $$Bool_and($$Nat_is_le(_n_iw_0, _p_iw_0), $$Nat_is_le(_n_fl_0, _p_fl_0)));
}

function $is_non_regressing_project(_prev_0, _next_0) {
  const _p_dc_0 = _prev_0["dc"];
  const _p_u_0 = _prev_0["unified"];
  const _n_dc_0 = _next_0["dc"];
  const _n_u_0 = _next_0["unified"];
  return $Bool_and($$is_non_regressing(_p_dc_0, _n_dc_0), $$is_non_regressing_unified(_p_u_0, _n_u_0));
}

function $release_gate_step(_ok_0, _prev_0, _cand_0) {
  if (_ok_0) {
    return _cand_0;
  } else {
    return _prev_0;
  }
}

function $accept_release(_prev_0, _cand_0) {
  return $release_gate_step($$is_non_regressing(_prev_0, _cand_0), _prev_0, _cand_0);
}

function $project_gate_step(_ok_0, _prev_0, _cand_0) {
  if (_ok_0) {
    return _cand_0;
  } else {
    return _prev_0;
  }
}

function $accept_project_release(_prev_0, _cand_0) {
  return $project_gate_step($$is_non_regressing_project(_prev_0, _cand_0), _prev_0, _cand_0);
}

function $apply_project_release_chain($0, $1) {
  for (;;) {
    {
      const _chain_0 = $0;
      const _cur_0 = $1;
      if (_chain_0.$ === "PChainEnd") {
        return _cur_0;
      } else {
        const _cand_0 = _chain_0["cand"];
        const _rest_0 = _chain_0["rest"];
        $0 = _rest_0;
        $1 = $$accept_project_release(_cur_0, _cand_0);
        continue;
      }
    }
  }
}

function $Nat_is_eq(_a_0, _b_0) {
  return $Cmp_is_eq(cmp_new(_a_0, _b_0));
}

function $Bool_and(_a_0, _b_0) {
  if (!_a_0) {
    return false;
  } else {
    return _b_0;
  }
}

function $Nat_is_le(_a_0, _b_0) {
  return $Cmp_is_le(cmp_new(_a_0, _b_0));
}

function $Nat_div(_a_0, _b_0) {
  return $Nat_div_go(nat_divmod(_a_0, _b_0));
}

function $Cmp_is_eq(_c_0) {
  if (_c_0.$ === "EQ") {
    return true;
  } else {
    return false;
  }
}

function $Cmp_is_le(_c_0) {
  if (_c_0.$ === "GT") {
    return false;
  } else {
    return true;
  }
}

function $Nat_div_go(_p_0) {
  const _q_0 = _p_0["fst"];
  return _q_0;
}

const $$profile_of_mode = $profile_of_mode;
const $$eval_ir = $eval_ir;
const $$compile_ir_acc = $compile_ir_acc;
const $$advance = $advance;
const $$run_fbo_passes = $run_fbo_passes;
const $$seq_append = $seq_append;
const $$apply_tag = $apply_tag;
const $$seq_map_tag = $seq_map_tag;
const $$seq_flatten = $seq_flatten;
const $$gpu_fence_step = $gpu_fence_step;
const $$live_ui_total_steps = $live_ui_total_steps;
const $$Nat_is_eq = $Nat_is_eq;
const $$flip_bit = $flip_bit;
const $$Bool_and = $Bool_and;
const $$worker_ch_accepts_completion = $worker_ch_accepts_completion;
const $$worker_ch_step = $worker_ch_step;
const $$err_chain = $err_chain;
const $$Nat_is_le = $Nat_is_le;
const $$Nat_div = $Nat_div;
const $$sheet_window_radius = $sheet_window_radius;
const $$is_non_regressing = $is_non_regressing;
const $$is_non_regressing_unified = $is_non_regressing_unified;
const $$is_non_regressing_project = $is_non_regressing_project;
const $$accept_project_release = $accept_project_release;
const TAB_0 = [1, 0];
const TAB_1 = [64, 32, 16];
const TAB_2 = [8, 4, 2];
const TAB_3 = [24, 48, 96];
const TAB_4 = [1, 4, 16];export default {
  "constitutional_law_count": run_lib(() => run_loop($constitutional_law_count()), 0),
  "max_constitutional_laws": run_lib(() => run_loop($max_constitutional_laws()), 0),
  "profile_of_mode": run_lib((a0) => run_loop($profile_of_mode(a0)), 1),
  "profile_fallback_count": run_lib((a0) => run_loop($profile_fallback_count(a0)), 1),
  "profile_edit_recompiles": run_lib((a0) => run_loop($profile_edit_recompiles(a0)), 1),
  "mode_fallback_count": run_lib((a0) => run_loop($mode_fallback_count(a0)), 1),
  "mode_edit_recompiles": run_lib((a0) => run_loop($mode_edit_recompiles(a0)), 1),
  "eval_ir": run_lib((a0) => run_loop($eval_ir(a0)), 1),
  "compile_ir_acc": run_lib((a0,a1) => run_loop($compile_ir_acc(a0,a1)), 2),
  "compile_ir": run_lib((a0) => run_loop($compile_ir(a0)), 1),
  "eval_bc": run_lib((a0,a1) => run_loop($eval_bc(a0,a1)), 2),
  "advance": run_lib((a0,a1) => run_loop($advance(nat_in(a0),a1)), 2),
  "run_fbo_passes": run_lib((a0,a1,a2) => run_loop($run_fbo_passes(nat_in(a0),nat_in(a1),a2)), 3),
  "seq_append": run_lib((a0,a1) => run_loop($seq_append(a0,a1)), 2),
  "apply_tag": run_lib((a0,a1) => run_loop($apply_tag(a0,a1)), 2),
  "seq_map_tag": run_lib((a0,a1) => run_loop($seq_map_tag(a0,a1)), 2),
  "seq_flatten": run_lib((a0) => run_loop($seq_flatten(a0)), 1),
  "gpu_fence_start": run_lib(() => run_loop($gpu_fence_start()), 0),
  "f_ev_submit": run_lib((a0) => run_loop($f_ev_submit(nat_in(a0))), 1),
  "f_ev_poll_done": run_lib(() => run_loop($f_ev_poll_done()), 0),
  "f_ev_poll_busy": run_lib(() => run_loop($f_ev_poll_busy()), 0),
  "f_ev_preempt": run_lib(() => run_loop($f_ev_preempt()), 0),
  "gpu_fence_inflight": run_lib((a0) => run_loop($gpu_fence_inflight(a0)), 1),
  "gpu_fence_step": run_lib((a0,a1) => run_loop($gpu_fence_step(a0,a1)), 2),
  "gpu_fence_run": run_lib((a0,a1) => run_loop($gpu_fence_run(a0,a1)), 2),
  "live_ui_has_display": run_lib((a0) => run_loop($live_ui_has_display(a0)), 1),
  "live_ui_total_steps": run_lib((a0,a1,a2) => run_loop($live_ui_total_steps(nat_in(a0),a1,nat_in(a2))), 3),
  "live_ui_is_recurrence": run_lib((a0,a1) => run_loop($live_ui_is_recurrence(nat_in(a0),a1)), 2),
  "live_ui_start": run_lib(() => run_loop($live_ui_start()), 0),
  "live_ui_preempt": run_lib((a0) => run_loop($live_ui_preempt(a0)), 1),
  "flip_bit": run_lib((a0) => run_loop($flip_bit(nat_in(a0))), 1),
  "live_ui_step_batch": run_lib((a0,a1) => run_loop($live_ui_step_batch(a0,nat_in(a1))), 2),
  "live_ui_must_present": run_lib((a0,a1) => run_loop($live_ui_must_present(a0,a1)), 2),
  "fbo_present_on_completion": run_lib((a0,a1,a2) => run_loop($fbo_present_on_completion(nat_in(a0),a1,a2)), 3),
  "ssaa_effective_tex_cap": run_lib(() => run_loop($ssaa_effective_tex_cap()), 0),
  "max_frame_wait_us": run_lib(() => run_loop($max_frame_wait_us()), 0),
  "max_safe_inlined_stmts": run_lib(() => run_loop($max_safe_inlined_stmts()), 0),
  "live_ui_certified_batch_cap_fast": run_lib((a0) => run_loop($live_ui_certified_batch_cap_fast(nat_in(a0))), 1),
  "live_ui_certified_batch_cap_heavy": run_lib((a0) => run_loop($live_ui_certified_batch_cap_heavy(nat_in(a0))), 1),
  "live_ui_certified_batch_cap": run_lib((a0,a1,a2) => run_loop($live_ui_certified_batch_cap(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
  "worker_ch_start": run_lib(() => run_loop($worker_ch_start()), 0),
  "w_ev_query_new": run_lib(() => run_loop($w_ev_query_new()), 0),
  "w_ev_cache_hit": run_lib(() => run_loop($w_ev_cache_hit()), 0),
  "w_ev_cancel": run_lib(() => run_loop($w_ev_cancel()), 0),
  "w_ev_complete": run_lib((a0) => run_loop($w_ev_complete(nat_in(a0))), 1),
  "w_ev_preempt": run_lib(() => run_loop($w_ev_preempt()), 0),
  "worker_ch_inflight_count": run_lib((a0) => run_loop($worker_ch_inflight_count(a0)), 1),
  "worker_ch_accepts_completion": run_lib((a0,a1) => run_loop($worker_ch_accepts_completion(a0,nat_in(a1))), 2),
  "worker_ch_commit_step": run_lib((a0,a1,a2,a3,a4,a5) => run_loop($worker_ch_commit_step(a0,nat_in(a1),a2,nat_in(a3),nat_in(a4),nat_in(a5))), 6),
  "worker_ch_step_ev": run_lib((a0,a1) => run_loop($worker_ch_step_ev(a0,a1)), 2),
  "worker_ch_step": run_lib((a0,a1) => run_loop($worker_ch_step(a0,a1)), 2),
  "worker_ch_committed_gen": run_lib((a0) => run_loop($worker_ch_committed_gen(a0)), 1),
  "worker_ch_run": run_lib((a0,a1) => run_loop($worker_ch_run(a0,a1)), 2),
  "quality_set_interacting": run_lib((a0,a1) => run_loop($quality_set_interacting(a0,a1)), 2),
  "project_render_quality": run_lib((a0) => run_loop($project_render_quality(a0)), 1),
  "err_step": run_lib((a0,a1,a2) => run_loop($err_step(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
  "err_chain": run_lib((a0,a1,a2,a3) => run_loop($err_chain(nat_in(a0),nat_in(a1),nat_in(a2),nat_in(a3))), 4),
  "certified_tier_from_48": run_lib((a0) => run_loop($certified_tier_from_48(a0)), 1),
  "certified_tier_from_24": run_lib((a0,a1) => run_loop($certified_tier_from_24(a0,nat_in(a1))), 2),
  "certified_precision_tier": run_lib((a0) => run_loop($certified_precision_tier(nat_in(a0))), 1),
  "tier_mantissa_bits": run_lib((a0) => run_loop($tier_mantissa_bits(nat_in(a0))), 1),
  "tier_word_cost": run_lib((a0) => run_loop($tier_word_cost(nat_in(a0))), 1),
  "qs96_unconditional_cost": run_lib(() => run_loop($qs96_unconditional_cost()), 0),
  "grid_coord_eq": run_lib((a0,a1) => run_loop($grid_coord_eq(a0,a1)), 2),
  "sample_grid": run_lib((a0,a1,a2) => run_loop($sample_grid(a0,nat_in(a1),nat_in(a2))), 3),
  "cam_pan_x": run_lib((a0,a1) => run_loop($cam_pan_x(a0,nat_in(a1))), 2),
  "cam_unpan_x": run_lib((a0,a1) => run_loop($cam_unpan_x(a0,nat_in(a1))), 2),
  "cam_pan_y": run_lib((a0,a1) => run_loop($cam_pan_y(a0,nat_in(a1))), 2),
  "cam_unpan_y": run_lib((a0,a1) => run_loop($cam_unpan_y(a0,nat_in(a1))), 2),
  "camera_required_bits": run_lib((a0) => run_loop($camera_required_bits(nat_in(a0))), 1),
  "sheet_window_radius": run_lib((a0,a1) => run_loop($sheet_window_radius(a0,nat_in(a1))), 2),
  "sheet_window_count": run_lib((a0,a1) => run_loop($sheet_window_count(a0,nat_in(a1))), 2),
  "make_release_profile": run_lib((a0,a1,a2,a3,a4,a5,a6,a7,a8,a9) => run_loop($make_release_profile(nat_in(a0),nat_in(a1),nat_in(a2),nat_in(a3),nat_in(a4),nat_in(a5),nat_in(a6),nat_in(a7),nat_in(a8),nat_in(a9))), 10),
  "make_unified_profile": run_lib((a0,a1,a2,a3,a4,a5,a6,a7,a8,a9) => run_loop($make_unified_profile(nat_in(a0),nat_in(a1),nat_in(a2),nat_in(a3),nat_in(a4),nat_in(a5),nat_in(a6),nat_in(a7),nat_in(a8),nat_in(a9))), 10),
  "make_project_release_profile": run_lib((a0,a1) => run_loop($make_project_release_profile(a0,a1)), 2),
  "project_dc": run_lib((a0) => run_loop($project_dc(a0)), 1),
  "is_non_regressing": run_lib((a0,a1) => run_loop($is_non_regressing(a0,a1)), 2),
  "is_non_regressing_unified": run_lib((a0,a1) => run_loop($is_non_regressing_unified(a0,a1)), 2),
  "is_non_regressing_project": run_lib((a0,a1) => run_loop($is_non_regressing_project(a0,a1)), 2),
  "release_gate_step": run_lib((a0,a1,a2) => run_loop($release_gate_step(a0,a1,a2)), 3),
  "accept_release": run_lib((a0,a1) => run_loop($accept_release(a0,a1)), 2),
  "project_gate_step": run_lib((a0,a1,a2) => run_loop($project_gate_step(a0,a1,a2)), 3),
  "accept_project_release": run_lib((a0,a1) => run_loop($accept_project_release(a0,a1)), 2),
  "apply_project_release_chain": run_lib((a0,a1) => run_loop($apply_project_release_chain(a0,a1)), 2),
};
