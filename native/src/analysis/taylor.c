#include "complex_engine.h"

#include <math.h>
#include <stdlib.h>

#define CE_TWO_PI 6.283185307179586476925286766559

int32_t ce_compute_taylor_coefficients(const ce_map_config *map_config,
                                       double center_re, double center_im, double radius,
                                       uint32_t step_count, uint32_t order,
                                       ce_complex *coefficients) {
    if (!map_config || !coefficients || !(radius > 0.0) || !step_count || order > 128u ||
        step_count <= order) return -1;
    ce_complex *samples = (ce_complex *)malloc((size_t)step_count * sizeof(ce_complex));
    ce_complex *values = (ce_complex *)malloc((size_t)step_count * sizeof(ce_complex));
    uint8_t *valid = (uint8_t *)malloc((size_t)step_count);
    double *acc_re = (double *)calloc((size_t)order + 1u, sizeof(double));
    double *acc_im = (double *)calloc((size_t)order + 1u, sizeof(double));
    if (!samples || !values || !valid || !acc_re || !acc_im) {
        free(samples); free(values); free(valid); free(acc_re); free(acc_im);
        return -2;
    }
    for (uint32_t k = 0; k < step_count; ++k) {
        const double theta = ((double)k / step_count) * CE_TWO_PI;
        samples[k].re = center_re + radius * cos(theta);
        samples[k].im = center_im + radius * sin(theta);
    }
    int32_t status = ce_evaluate_points(map_config, samples, step_count, values, valid);
    if (status == 0) {
        for (uint32_t k = 0; k < step_count; ++k) {
            if (!valid[k] || !isfinite(values[k].re) || !isfinite(values[k].im)) { status = -3; break; }
            const double theta = ((double)k / step_count) * CE_TWO_PI;
            const double step_re = cos(-theta), step_im = sin(-theta);
            double rot_re = 1.0, rot_im = 0.0;
            for (uint32_t n = 0; n <= order; ++n) {
                acc_re[n] += values[k].re * rot_re - values[k].im * rot_im;
                acc_im[n] += values[k].re * rot_im + values[k].im * rot_re;
                const double next_re = rot_re * step_re - rot_im * step_im;
                rot_im = rot_re * step_im + rot_im * step_re;
                rot_re = next_re;
            }
        }
    }
    if (status == 0) {
        const double inv_n = 1.0 / (double)step_count;
        for (uint32_t n = 0; n <= order; ++n) {
            const double denom = pow(radius, (double)n);
            const double cr = (acc_re[n] * inv_n) / denom;
            const double ci = (acc_im[n] * inv_n) / denom;
            if (!isfinite(cr) || !isfinite(ci)) { status = -3; break; }
            coefficients[n].re = cr;
            coefficients[n].im = ci;
        }
    }
    free(samples); free(values); free(valid); free(acc_re); free(acc_im);
    return status;
}
