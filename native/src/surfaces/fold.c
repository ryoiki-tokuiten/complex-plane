#include "complex_engine.h"

#include <math.h>
#include <stdint.h>
#include <stdlib.h>

#define CE_FOLD_RADIUS 5.0
#define CE_FOLD_TOLERANCE_RATIO 0.0004
#define CE_FOLD_MAX_CURVE_POINTS 8192u

typedef struct { double source_re, mapped_re, mapped_im; } ce_fold_point;

typedef struct {
    ce_fold_point *values;
    uint32_t count, capacity;
    uint32_t *offsets, *sets;
    uint32_t group_count, group_capacity;
} ce_fold_groups;

static int fold_map_one(const ce_map_config *config, ce_complex src, ce_complex *mapped) {
    uint8_t valid = 0u;
    return isfinite(src.re) && isfinite(src.im) &&
        ce_evaluate_points(config, &src, 1u, mapped, &valid) == 0 && valid &&
        isfinite(mapped->re) && isfinite(mapped->im);
}

static inline int fold_visible(ce_complex p, double x0, double x1, double y0, double y1) {
    return p.re >= x0 && p.re <= x1 && p.im >= y0 && p.im <= y1;
}

static int fold_start_group(ce_fold_groups *g, uint32_t set) {
    if (g->group_count >= g->group_capacity) return 0;
    g->offsets[g->group_count] = g->count;
    g->sets[g->group_count++] = set;
    return 1;
}

static int fold_push(ce_fold_groups *g, ce_fold_point pt) {
    if (g->count >= g->capacity) return 0;
    g->values[g->count++] = pt;
    return 1;
}

int32_t ce_build_grid_fold(const ce_map_config *config,
                           const ce_complex *source_points,
                           const uint32_t *source_offsets,
                           const uint8_t *point_roles, uint32_t point_set_count,
                           double source_x_min, double source_x_max,
                           double output_x_min, double output_x_max,
                           double output_y_min, double output_y_max,
                           double height_scale,
                           float *line_positions, uint32_t line_position_capacity,
                           uint32_t *line_offsets, uint32_t *line_point_sets,
                           float *point_positions, uint32_t point_position_capacity,
                           uint32_t *point_offsets, uint32_t *point_point_sets,
                           uint32_t stats[4], double mapping[4]) {
    if (!config || !source_points || !source_offsets || !point_roles || !point_set_count ||
        !line_positions || !line_offsets || !line_point_sets || !point_positions ||
        !point_offsets || !point_point_sets || !stats || !mapping) return -1;

    ce_complex *buf_z = malloc(CE_FOLD_MAX_CURVE_POINTS * sizeof(ce_complex));
    ce_complex *buf_w = malloc(CE_FOLD_MAX_CURVE_POINTS * sizeof(ce_complex));
    ce_fold_groups lines = {
        malloc(line_position_capacity * sizeof(ce_fold_point)), 0u, line_position_capacity,
        malloc((line_position_capacity + 1u) * sizeof(uint32_t)),
        malloc((line_position_capacity + 1u) * sizeof(uint32_t)), 0u, line_position_capacity
    };
    ce_fold_groups points = {
        malloc(point_position_capacity * sizeof(ce_fold_point)), 0u, point_position_capacity,
        malloc((point_set_count + 1u) * sizeof(uint32_t)),
        malloc((point_set_count + 1u) * sizeof(uint32_t)), 0u, point_set_count
    };
    int32_t status = 0;
    if (!buf_z || !buf_w || !lines.values || !lines.offsets || !lines.sets ||
        !points.values || !points.offsets || !points.sets) { status = -2; goto done; }

    double min_mx = INFINITY, max_mx = -INFINITY, min_my = INFINITY, max_my = -INFINITY;
    const double max_span = fmax(output_x_max - output_x_min, output_y_max - output_y_min);
    const ce_curve_params curve_cfg = {
        .box_x0 = output_x_min, .box_x1 = output_x_max, .box_y0 = output_y_min, .box_y1 = output_y_max,
        .anchor_re = 0.5 * (output_x_min + output_x_max), .anchor_im = 0.5 * (output_y_min + output_y_max),
        .scale_x = 1.0, .scale_y = 1.0,
        .render_limit = fmax(fabs(output_x_min), fabs(output_x_max)) * 8.0 + max_span * 4.0,
        .tolerance_sq = pow(max_span * CE_FOLD_TOLERANCE_RATIO, 2.0),
        .max_segment_sq = pow(max_span * 0.04, 2.0),
        .min_segment_sq = pow(max_span * 1e-4, 2.0),
        .max_depth = 14u, .budget = CE_FOLD_MAX_CURVE_POINTS,
        .output_world = 1u, .use_box_cull = 1u, .stereographic = 0u
    };

    for (uint32_t set = 0u; set < point_set_count; ++set) {
        const uint32_t start = source_offsets[set], end = source_offsets[set + 1u];
        if (point_roles[set]) {
            const uint32_t g0 = points.count;
            if (!fold_start_group(&points, set)) { status = -3; goto done; }
            for (uint32_t i = start; i < end; ++i) {
                ce_complex m;
                if (!fold_map_one(config, source_points[i], &m) || !fold_visible(m, output_x_min, output_x_max, output_y_min, output_y_max)) continue;
                if (!fold_push(&points, (ce_fold_point){source_points[i].re, m.re, m.im})) { status = -3; goto done; }
                min_mx = fmin(min_mx, m.re); max_mx = fmax(max_mx, m.re);
                min_my = fmin(min_my, m.im); max_my = fmax(max_my, m.im);
            }
            if (points.count == g0) --points.group_count;
            continue;
        }
        if (end - start < 2u) continue;
        const int32_t n = ce_adaptive_sample_curve(
            config, source_points + start, end - start, &curve_cfg, buf_z, buf_w, CE_FOLD_MAX_CURVE_POINTS
        );
        if (n < 0) { status = n; goto done; }

        uint32_t g0 = lines.count;
        int open = 0;
        for (int32_t i = 0; i < n; ++i) {
            if (!isfinite(buf_w[i].re) || !isfinite(buf_w[i].im) ||
                !fold_visible(buf_w[i], output_x_min, output_x_max, output_y_min, output_y_max)) {
                if (open && lines.count - g0 < 2u) { lines.count = g0; --lines.group_count; }
                open = 0;
                continue;
            }
            if (!open) {
                if (!fold_start_group(&lines, set)) { status = -3; goto done; }
                g0 = lines.count; open = 1;
            }
            if (!fold_push(&lines, (ce_fold_point){buf_z[i].re, buf_w[i].re, buf_w[i].im})) { status = -3; goto done; }
            min_mx = fmin(min_mx, buf_w[i].re); max_mx = fmax(max_mx, buf_w[i].re);
            min_my = fmin(min_my, buf_w[i].im); max_my = fmax(max_my, buf_w[i].im);
        }
        if (open && lines.count - g0 < 2u) { lines.count = g0; --lines.group_count; }
    }

    if (!lines.group_count && !points.group_count) {
        stats[0] = stats[1] = stats[2] = stats[3] = 0u;
        mapping[0] = mapping[1] = mapping[2] = 0.0; mapping[3] = 1.0;
        goto done;
    }
    const double src_c = 0.5 * (source_x_min + source_x_max);
    const double mx_c = 0.5 * (min_mx + max_mx), my_c = 0.5 * (min_my + max_my);
    const double span = fmax(fmax(max_mx - min_mx, max_my - min_my), fmax(source_x_max - source_x_min, 1e-6));
    const double scale = 2.0 * CE_FOLD_RADIUS / span;
    for (uint32_t i = 0u; i < lines.count; ++i) {
        line_positions[i * 3u] = (float)((lines.values[i].mapped_re - mx_c) * scale);
        line_positions[i * 3u + 1u] = (float)((lines.values[i].source_re - src_c) * scale * height_scale);
        line_positions[i * 3u + 2u] = (float)((lines.values[i].mapped_im - my_c) * scale);
    }
    for (uint32_t i = 0u; i < points.count; ++i) {
        point_positions[i * 3u] = (float)((points.values[i].mapped_re - mx_c) * scale);
        point_positions[i * 3u + 1u] = (float)((points.values[i].source_re - src_c) * scale * height_scale);
        point_positions[i * 3u + 2u] = (float)((points.values[i].mapped_im - my_c) * scale);
    }
    for (uint32_t g = 0u; g < lines.group_count; ++g) { line_offsets[g] = lines.offsets[g]; line_point_sets[g] = lines.sets[g]; }
    line_offsets[lines.group_count] = lines.count;
    for (uint32_t g = 0u; g < points.group_count; ++g) { point_offsets[g] = points.offsets[g]; point_point_sets[g] = points.sets[g]; }
    point_offsets[points.group_count] = points.count;
    stats[0] = lines.group_count; stats[1] = lines.count; stats[2] = points.group_count; stats[3] = points.count;
    mapping[0] = mx_c; mapping[1] = my_c; mapping[2] = src_c; mapping[3] = scale;

done:
    free(buf_z); free(buf_w);
    free(lines.values); free(lines.offsets); free(lines.sets);
    free(points.values); free(points.offsets); free(points.sets);
    return status;
}

int32_t ce_build_fold_preimage_markers(const ce_map_config *config,
                                       const ce_complex *roots, uint32_t root_count,
                                       double mapped_center_x, double mapped_center_y,
                                       double source_center, double scale, double height_scale,
                                       float *positions) {
    if (!config || !roots || !positions || !isfinite(scale) || scale == 0.0) return -1;
    uint32_t count = 0u;
    for (uint32_t i = 0u; i < root_count; ++i) {
        ce_complex m;
        if (!fold_map_one(config, roots[i], &m)) continue;
        positions[count * 3u] = (float)((m.re - mapped_center_x) * scale);
        positions[count * 3u + 1u] = (float)((roots[i].re - source_center) * scale * height_scale);
        positions[count * 3u + 2u] = (float)((m.im - mapped_center_y) * scale);
        ++count;
    }
    return (int32_t)count;
}
