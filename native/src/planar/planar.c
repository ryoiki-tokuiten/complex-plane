#include "complex_engine.h"

#include <math.h>
#include <stdint.h>
#include <stdlib.h>

#define CE_STACK_MAX 64u
#define CE_SPAN_SPLIT_LIMIT 512u
#define CE_MAX_ABS 1e150

static ce_complex *ce_seed_buf = NULL;
static uint32_t ce_seed_cap = 0u;

static int ensure_seed_buf(uint32_t count) {
    if (count <= ce_seed_cap) return 1;
    uint32_t cap = ce_seed_cap ? ce_seed_cap : 512u;
    while (cap < count) cap *= 2u;
    ce_complex *next = (ce_complex *)realloc(ce_seed_buf, (size_t)cap * sizeof(ce_complex));
    if (!next) return 0;
    ce_seed_buf = next;
    ce_seed_cap = cap;
    return 1;
}

static inline int is_finite_c(ce_complex v) {
    return isfinite(v.re) && isfinite(v.im);
}

static inline int eval_one(const ce_map_config *config, ce_complex z, ce_complex *w) {
    uint8_t valid = 0u;
    return ce_evaluate_points(config, &z, 1u, w, &valid) == 0 && valid && is_finite_c(*w);
}

static inline uint32_t outcode(const ce_curve_params *p, ce_complex w) {
    return (w.re < p->box_x0 ? 1u : w.re > p->box_x1 ? 2u : 0u) |
           (w.im < p->box_y0 ? 4u : w.im > p->box_y1 ? 8u : 0u);
}

static inline void project_metric(const ce_curve_params *p, ce_complex w, double out[3]) {
    if (p->stereographic) {
        if (fmax(fabs(w.re), fabs(w.im)) > 1e8) { out[0] = 0.0; out[1] = 1.0; out[2] = 0.0; return; }
        const double r2 = w.re * w.re + w.im * w.im;
        const double inv = 1.0 / (r2 + 1.0);
        out[0] = 2.0 * w.re * inv; out[1] = (r2 - 1.0) * inv; out[2] = 2.0 * w.im * inv;
    } else {
        out[0] = (w.re - p->anchor_re) * p->scale_x;
        out[1] = -(w.im - p->anchor_im) * p->scale_y;
        out[2] = 0.0;
    }
}

typedef struct { ce_complex z0, w0, z1, w1; uint8_t v0, v1; uint32_t depth; } span_frame;

/* Single general adaptive curve sampler shared by 2D planar grids, polylines, 3D folds, and 3D manifolds.
 * Breaks cleanly (NaN) at any unresolved discontinuity, pole, or branch cut instead of emitting fake chords. */
int32_t ce_adaptive_sample_curve(const ce_map_config *config,
                                 const ce_complex *input, uint32_t input_count,
                                 const ce_curve_params *p,
                                 ce_complex *out_source, ce_complex *out_mapped,
                                 uint32_t capacity) {
    if (!config || !input || !input_count || !p || !out_mapped || !capacity) return 0;
    uint32_t count = 0u;
    const uint32_t limit = p->budget && p->budget < capacity ? p->budget : capacity;
    int open = 0;

    #define EMIT_PT(zv, wv) do { \
        if (!open && count && !isnan(out_mapped[count - 1u].re)) { \
            if (out_source) out_source[count] = (ce_complex){NAN, NAN}; \
            out_mapped[count++] = (ce_complex){NAN, NAN}; \
        } \
        if (out_source) out_source[count] = (zv); \
        out_mapped[count++] = p->output_world ? (wv) : (ce_complex){p->origin_x + (wv).re * p->scale_x, p->origin_y - (wv).im * p->scale_y}; \
        open = 1; \
    } while (0)

    int has_prev = 0;
    ce_complex pz = {0.0, 0.0}, pw = {NAN, NAN};
    uint8_t pv = 0u;
    span_frame stack[CE_STACK_MAX];

    for (uint32_t i = 0u; i < input_count; ++i) {
        const ce_complex z = input[i];
        if (!is_finite_c(z)) { has_prev = 0; open = 0; continue; }
        ce_complex w = {NAN, NAN};
        const uint8_t v = (uint8_t)eval_one(config, z, &w);
        if (!has_prev) { has_prev = 1; pz = z; pw = w; pv = v; continue; }

        uint32_t sp = 0u, span_splits = 0u;
        stack[sp++] = (span_frame){pz, pw, z, w, pv, v, 0u};
        pz = z; pw = w; pv = v;

        while (sp > 0u) {
            const span_frame f = stack[--sp];
            const int can_split = span_splits < CE_SPAN_SPLIT_LIMIT && f.depth < p->max_depth && count + 8u < limit && sp + 2u <= CE_STACK_MAX;
            const ce_complex zm = {(f.z0.re + f.z1.re) * 0.5, (f.z0.im + f.z1.im) * 0.5};
            ce_complex wm = {NAN, NAN};
            const uint8_t vm = (uint8_t)eval_one(config, zm, &wm);

            if (!f.v0 || !f.v1 || !vm) {
                if ((f.v0 || f.v1 || vm) && can_split) {
                    if (f.depth >= 8u) ++span_splits;
                    stack[sp++] = (span_frame){zm, wm, f.z1, f.w1, vm, f.v1, f.depth + 1u};
                    stack[sp++] = (span_frame){f.z0, f.w0, zm, wm, f.v0, vm, f.depth + 1u};
                } else open = 0;
                continue;
            }

            uint32_t cull_all = 0u;
            if (p->use_box_cull) {
                const uint32_t o0 = outcode(p, f.w0), om = outcode(p, wm), o1 = outcode(p, f.w1);
                cull_all = o0 & om & o1;
                if (f.depth >= 1u && cull_all) { open = 0; continue; }
                const int over = fabs(f.w0.re) > p->render_limit || fabs(f.w0.im) > p->render_limit ||
                                 fabs(f.w1.re) > p->render_limit || fabs(f.w1.im) > p->render_limit ||
                                 fabs(wm.re) > p->render_limit || fabs(wm.im) > p->render_limit;
                if ((o0 | o1) && over) {
                    if (can_split) {
                        if (f.depth >= 8u) ++span_splits;
                        stack[sp++] = (span_frame){zm, wm, f.z1, f.w1, vm, f.v1, f.depth + 1u};
                        stack[sp++] = (span_frame){f.z0, f.w0, zm, wm, f.v0, vm, f.depth + 1u};
                    } else open = 0;
                    continue;
                }
            }

            double a[3], m[3], b[3];
            project_metric(p, f.w0, a); project_metric(p, wm, m); project_metric(p, f.w1, b);
            const double dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
            const double len_sq = dx * dx + dy * dy + dz * dz;
            const double u0 = m[0] - a[0], u1 = m[1] - a[1], u2 = m[2] - a[2];
            const double v0 = b[0] - m[0], v1 = b[1] - m[1], v2 = b[2] - m[2];
            const double dot = u0 * v0 + u1 * v1 + u2 * v2;
            const double mx = m[0] - 0.5 * (a[0] + b[0]), my = m[1] - 0.5 * (a[1] + b[1]), mz = m[2] - 0.5 * (a[2] + b[2]);
            const double mid_sq = mx * mx + my * my + mz * mz;
            const double cx = u1 * dz - u2 * dy, cy = u2 * dx - u0 * dz, cz = u0 * dy - u1 * dx;
            const double perp_sq = len_sq > 1e-18 ? (cx * cx + cy * cy + cz * cz) / len_sq : (u0 * u0 + u1 * u1 + u2 * u2);

            const int subpixel = len_sq <= p->min_segment_sq && mid_sq <= p->min_segment_sq;
            const int smooth = subpixel || (
                perp_sq <= p->tolerance_sq && mid_sq <= p->tolerance_sq * 16.0 &&
                dot >= 0.0 && len_sq <= p->max_segment_sq
            );

            if (!smooth) {
                if (can_split) {
                    if (f.depth >= 8u) ++span_splits;
                    stack[sp++] = (span_frame){zm, wm, f.z1, f.w1, vm, f.v1, f.depth + 1u};
                    stack[sp++] = (span_frame){f.z0, f.w0, zm, wm, f.v0, vm, f.depth + 1u};
                } else open = 0;
                continue;
            }
            if (count + 4u > limit) { open = 0; break; }
            if (cull_all) { open = 0; continue; }

            if (!open) EMIT_PT(f.z0, f.w0);
            if (!subpixel) EMIT_PT(zm, wm);
            EMIT_PT(f.z1, f.w1);
        }
    }
    #undef EMIT_PT
    return (int32_t)count;
}

static ce_curve_params make_planar_params(double x0, double x1, double y0, double y1,
                                          double ox, double oy, double sx, double sy,
                                          double limit, double tol_sq, double max_seg_sq,
                                          uint32_t max_depth, uint32_t output_world, uint32_t cap) {
    const double px = (x1 - x0) * 0.35, py = (y1 - y0) * 0.35;
    const double clamped_tol = fmax(tol_sq, 0.01);
    return (ce_curve_params){
        .box_x0 = x0 - px, .box_x1 = x1 + px, .box_y0 = y0 - py, .box_y1 = y1 + py,
        .anchor_re = 0.5 * (x0 + x1), .anchor_im = 0.5 * (y0 + y1),
        .origin_x = ox, .origin_y = oy, .scale_x = sx, .scale_y = sy,
        .render_limit = fmax(limit, fmax(fmax(fabs(x0 - px), fabs(x1 + px)), fmax(fabs(y0 - py), fabs(y1 + py))) * 8.0),
        .tolerance_sq = clamped_tol, .max_segment_sq = max_seg_sq,
        .min_segment_sq = fmax(0.25, clamped_tol),
        .max_depth = max_depth, .budget = cap > 32768u ? 32768u : cap,
        .output_world = output_world, .use_box_cull = 1u, .stereographic = 0u
    };
}

int32_t ce_build_planar_line(const ce_map_config *config,
                             double start_re, double start_im, double end_re, double end_im,
                             uint32_t sample_count,
                             double vis_x_min, double vis_x_max, double vis_y_min, double vis_y_max,
                             double scale_x, double scale_y, double render_limit,
                             double jump_threshold_sq, double tolerance_sq,
                             uint32_t has_branch_cuts, double branch_cut_angle,
                             ce_complex *output, uint32_t output_capacity) {
    (void)jump_threshold_sq; (void)has_branch_cuts; (void)branch_cut_angle;
    if (!config || !output || !output_capacity || !sample_count || sample_count > 1000000u ||
        !isfinite(start_re) || !isfinite(start_im) || !isfinite(end_re) || !isfinite(end_im) ||
        !(vis_x_max > vis_x_min) || !(vis_y_max > vis_y_min) || scale_x == 0.0 || scale_y == 0.0) return -1;
    uint32_t seeds = sample_count < 64u ? 64u : sample_count > 256u ? 256u : sample_count;
    if (!ensure_seed_buf(seeds + 1u)) return -2;
    for (uint32_t i = 0u; i <= seeds; ++i) {
        const double t = (double)i / seeds;
        ce_seed_buf[i] = i == seeds ? (ce_complex){end_re, end_im}
            : (ce_complex){start_re + (end_re - start_re) * t, start_im + (end_im - start_im) * t};
    }
    const ce_curve_params p = make_planar_params(
        vis_x_min, vis_x_max, vis_y_min, vis_y_max, 0.0, 0.0, scale_x, scale_y, render_limit,
        tolerance_sq, tolerance_sq >= 0.2 ? 1024.0 : 144.0, tolerance_sq >= 0.2 ? 12u : 18u, 1u, output_capacity
    );
    return ce_adaptive_sample_curve(config, ce_seed_buf, seeds + 1u, &p, NULL, output, output_capacity);
}

int32_t ce_build_planar_lines(const ce_map_config *config,
                              const ce_complex *starts, const ce_complex *ends,
                              const uint32_t *sample_counts, uint32_t line_count,
                              double vis_x_min, double vis_x_max, double vis_y_min, double vis_y_max,
                              double scale_x, double scale_y, double render_limit,
                              double jump_threshold_sq, double tolerance_sq,
                              uint32_t has_branch_cuts, double branch_cut_angle,
                              ce_complex *output, uint32_t output_capacity, uint32_t *line_offsets) {
    if (!config || !starts || !ends || !sample_counts || !line_count || !output || !line_offsets) return -1;
    uint32_t total = 0u;
    line_offsets[0] = 0u;
    for (uint32_t i = 0u; i < line_count; ++i) {
        const uint32_t rem = output_capacity - total;
        const uint32_t fair = rem / (line_count - i);
        const int32_t n = fair >= 4u ? ce_build_planar_line(
            config, starts[i].re, starts[i].im, ends[i].re, ends[i].im, sample_counts[i],
            vis_x_min, vis_x_max, vis_y_min, vis_y_max, scale_x, scale_y, render_limit,
            jump_threshold_sq, tolerance_sq, has_branch_cuts, branch_cut_angle,
            output + total, fair
        ) : 0;
        if (n < 0) return n;
        total += (uint32_t)n;
        line_offsets[i + 1u] = total;
    }
    return (int32_t)total;
}

int32_t ce_build_planar_polyline(const ce_map_config *config,
                                 const ce_complex *input, uint32_t input_count,
                                 double vis_x_min, double vis_x_max, double vis_y_min, double vis_y_max,
                                 double origin_x, double origin_y,
                                 double scale_x, double scale_y, double render_limit,
                                 double jump_threshold_sq, double tolerance_sq,
                                 double max_segment_sq, uint32_t max_depth,
                                 uint32_t has_branch_cuts, double branch_cut_angle,
                                 ce_complex *output, uint32_t output_capacity) {
    (void)jump_threshold_sq; (void)has_branch_cuts; (void)branch_cut_angle;
    if (!config || !input || !input_count || !output || !output_capacity ||
        !(vis_x_max > vis_x_min) || !(vis_y_max > vis_y_min) || scale_x == 0.0 || scale_y == 0.0 || max_depth > 20u) return -1;
    const ce_curve_params p = make_planar_params(
        vis_x_min, vis_x_max, vis_y_min, vis_y_max, origin_x, origin_y, scale_x, scale_y,
        render_limit, tolerance_sq, max_segment_sq, max_depth, 0u, output_capacity
    );
    return ce_adaptive_sample_curve(config, input, input_count, &p, NULL, output, output_capacity);
}

int32_t ce_build_manifold_curves(const ce_map_config *config,
                                 const ce_complex *input, const uint32_t *input_offsets,
                                 uint32_t curve_count,
                                 double bound_limit, double tolerance_sq, double max_segment_sq,
                                 double jump_threshold_sq, uint32_t max_depth,
                                 uint32_t stereographic,
                                 uint32_t has_branch_cuts, double branch_cut_angle,
                                 ce_complex *output, uint32_t output_capacity, uint32_t *output_offsets) {
    (void)jump_threshold_sq; (void)has_branch_cuts; (void)branch_cut_angle;
    if (!config || !input || !input_offsets || !curve_count || !output || !output_capacity || !output_offsets ||
        !(bound_limit > 0.0) || !(tolerance_sq > 0.0) || !(max_segment_sq > 0.0) || max_depth > 16u || stereographic > 1u) return -1;
    uint32_t total = 0u;
    output_offsets[0] = 0u;
    for (uint32_t c = 0u; c < curve_count; ++c) {
        const uint32_t start = input_offsets[c], end = input_offsets[c + 1u];
        if (end < start) return -1;
        const uint32_t rem = output_capacity - total;
        const uint32_t fair = rem / (curve_count - c);
        const ce_curve_params p = {
            .box_x0 = -bound_limit, .box_x1 = bound_limit, .box_y0 = -bound_limit, .box_y1 = bound_limit,
            .scale_x = 1.0, .scale_y = 1.0,
            .render_limit = stereographic ? CE_MAX_ABS : bound_limit * 2.0,
            .tolerance_sq = tolerance_sq, .max_segment_sq = max_segment_sq,
            .min_segment_sq = stereographic ? 1e-6 : 1e-4,
            .max_depth = max_depth, .budget = fair > 4096u ? 4096u : fair,
            .output_world = 1u, .use_box_cull = stereographic ? 0u : 1u, .stereographic = stereographic
        };
        const int32_t n = (end > start && fair >= 4u)
            ? ce_adaptive_sample_curve(config, input + start, end - start, &p, NULL, output + total, fair)
            : 0;
        if (n < 0) return n;
        total += (uint32_t)n;
        output_offsets[c + 1u] = total;
    }
    return (int32_t)total;
}
