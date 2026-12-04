#include "complex_engine.h"
#include "ce_limits.h"
#include "expression_internal.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define CE_PI 3.141592653589793238462643383279502884
#define CE_TWO_PI (2.0 * CE_PI)

static ce_complex ce_make(double re, double im) {
    ce_complex value = { re, im };
    return value;
}

void *ce_alloc(size_t size) { return malloc(size); }
void ce_free(void *pointer) { free(pointer); }
uint32_t ce_abi_version(void) { return 3; }

ce_complex ce_add(ce_complex a, ce_complex b) {
    return ce_make(a.re + b.re, a.im + b.im);
}

ce_complex ce_sub(ce_complex a, ce_complex b) {
    return ce_make(a.re - b.re, a.im - b.im);
}

ce_complex ce_mul(ce_complex a, ce_complex b) {
    return ce_make(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
}

ce_complex ce_div(ce_complex numerator, ce_complex denominator) {
    const double abs_re = fabs(denominator.re);
    const double abs_im = fabs(denominator.im);
    const double scale = fmax(abs_re, abs_im);

    if (scale == 0.0) return ce_make(NAN, NAN);

    if (abs_re >= abs_im) {
        const double ratio = denominator.im / denominator.re;
        const double divisor = denominator.re + denominator.im * ratio;
        return ce_make(
            (numerator.re + numerator.im * ratio) / divisor,
            (numerator.im - numerator.re * ratio) / divisor
        );
    }

    const double ratio = denominator.re / denominator.im;
    const double divisor = denominator.im + denominator.re * ratio;
    return ce_make(
        (numerator.re * ratio + numerator.im) / divisor,
        (numerator.im * ratio - numerator.re) / divisor
    );
}

static double ce_log_hypot(double re, double im) {
    const double abs_re = fabs(re);
    const double abs_im = fabs(im);
    const double scale = fmax(abs_re, abs_im);
    if (scale == 0.0) return -INFINITY;
    if (scale < 1e154 && scale > 1e-154) return 0.5 * log(re * re + im * im);
    return log(scale) + 0.5 * log((re / scale) * (re / scale) + (im / scale) * (im / scale));
}

static ce_complex ce_exp(ce_complex z) {
    const double magnitude = exp(z.re);
    return ce_make(magnitude * cos(z.im), magnitude * sin(z.im));
}

static ce_complex ce_log(ce_complex z, const ce_function_config *config) {
    double argument = atan2(z.im, z.re);
    if (config && config->branch_cut_is_ray) {
        const double angle = config->branch_cut_angle;
        while (argument > angle) argument -= CE_TWO_PI;
        while (argument <= angle - CE_TWO_PI) argument += CE_TWO_PI;
    }
    if (z.re == 0.0 && z.im == 0.0) return ce_make(-INFINITY, 0.0);
    return ce_make(ce_log_hypot(z.re, z.im), argument);
}

static inline ce_complex ce_pow_integer(ce_complex base, int64_t exponent) {
    if (exponent == 0) return ce_make(1.0, 0.0);
    if (exponent == 1) return base;
    if (exponent == 2) {
        return ce_make(base.re * base.re - base.im * base.im, 2.0 * base.re * base.im);
    }
    if (exponent == 3) {
        const double r2 = base.re * base.re;
        const double i2 = base.im * base.im;
        return ce_make(base.re * (r2 - 3.0 * i2), base.im * (3.0 * r2 - i2));
    }
    if (exponent == 4) {
        const double r2 = base.re * base.re;
        const double i2 = base.im * base.im;
        return ce_make(r2 * r2 - 6.0 * r2 * i2 + i2 * i2, 4.0 * base.re * base.im * (r2 - i2));
    }
    if (exponent == -1) return ce_div(ce_make(1.0, 0.0), base);
    if (exponent == -2) {
        ce_complex inv = ce_div(ce_make(1.0, 0.0), base);
        return ce_mul(inv, inv);
    }
    const int negative = exponent < 0;
    uint64_t n = negative ? (uint64_t)(-exponent) : (uint64_t)exponent;
    if (negative) base = ce_div(ce_make(1.0, 0.0), base);
    ce_complex result = ce_make(1.0, 0.0);
    while (n) {
        if (n & 1u) result = ce_mul(result, base);
        n >>= 1u;
        if (n) base = ce_mul(base, base);
    }
    return result;
}

ce_complex ce_pow(ce_complex base, ce_complex exponent) {
    if (base.re == 0.0 && base.im == 0.0) {
        if (exponent.re > 0.0) return ce_make(0.0, 0.0);
        if (exponent.re == 0.0 && exponent.im == 0.0) return ce_make(1.0, 0.0);
        return ce_make(NAN, NAN);
    }
    if (exponent.im == 0.0) {
        if (isfinite(exponent.re) && floor(exponent.re) == exponent.re &&
            fabs(exponent.re) <= 9007199254740991.0) {
            return ce_pow_integer(base, (int64_t)exponent.re);
        }
        if (base.im == 0.0) {
            if (base.re >= 0.0) return ce_make(exp(exponent.re * log(base.re)), 0.0);
            const double magnitude = exp(exponent.re * log(-base.re));
            const double doubled = exponent.re * 2.0;
            if (floor(doubled) == doubled && fabs(doubled) <= 9007199254740991.0) {
                int quadrant = (int)fmod(fmod(doubled, 4.0) + 4.0, 4.0);
                if (quadrant == 0) return ce_make(magnitude, 0.0);
                if (quadrant == 1) return ce_make(0.0, magnitude);
                if (quadrant == 2) return ce_make(-magnitude, 0.0);
                return ce_make(0.0, -magnitude);
            }
            const double angle = exponent.re * CE_PI;
            return ce_make(magnitude * cos(angle), magnitude * sin(angle));
        }
        const double p_re = exponent.re * ce_log_hypot(base.re, base.im);
        const double p_im = exponent.re * atan2(base.im, base.re);
        const double mag = exp(p_re);
        return ce_make(mag * cos(p_im), mag * sin(p_im));
    }
    const double log_re = ce_log_hypot(base.re, base.im);
    const double log_im = atan2(base.im, base.re);
    return ce_exp(ce_make(
        exponent.re * log_re - exponent.im * log_im,
        exponent.re * log_im + exponent.im * log_re
    ));
}

static ce_complex ce_sqrt(ce_complex z) {
    const double r = hypot(z.re, z.im);
    if (r == 0.0) return ce_make(0.0, 0.0);
    if (z.re >= 0.0) {
        const double re = sqrt(0.5 * (r + z.re));
        return ce_make(re, z.im / (2.0 * re));
    }
    const double im = copysign(sqrt(0.5 * (r - z.re)), z.im);
    return ce_make(fabs(z.im) / (2.0 * fabs(im)), im);
}

static inline ce_complex ce_sin(ce_complex z) {
    return ce_make(sin(z.re) * cosh(z.im), cos(z.re) * sinh(z.im));
}

static inline ce_complex ce_cos(ce_complex z) {
    return ce_make(cos(z.re) * cosh(z.im), -sin(z.re) * sinh(z.im));
}

static inline ce_complex ce_tan(ce_complex z) {
    if (fabs(z.im) >= 36.0) return ce_make(0.0, copysign(1.0, z.im));
    const double r2 = 2.0 * z.re, i2 = 2.0 * z.im;
    const double denom = cos(r2) + cosh(i2);
    if (denom == 0.0) return ce_make(NAN, NAN);
    return ce_make(sin(r2) / denom, sinh(i2) / denom);
}

static inline ce_complex ce_sec(ce_complex z) {
    const double ay = fabs(z.im);
    if (ay >= 36.0) {
        const double mag = 2.0 * exp(-ay);
        return ce_make(mag * cos(z.re), (z.im >= 0.0 ? mag : -mag) * sin(z.re));
    }
    return ce_div(ce_make(1.0, 0.0), ce_cos(z));
}

static inline ce_complex ce_sinh(ce_complex z) {
    return ce_make(sinh(z.re) * cos(z.im), cosh(z.re) * sin(z.im));
}

static inline ce_complex ce_tanh(ce_complex z) {
    if (fabs(z.re) >= 36.0) return ce_make(copysign(1.0, z.re), 0.0);
    const double r2 = 2.0 * z.re, i2 = 2.0 * z.im;
    const double denom = cosh(r2) + cos(i2);
    if (denom == 0.0) return ce_make(NAN, NAN);
    return ce_make(sinh(r2) / denom, sin(i2) / denom);
}

static ce_complex ce_asin(ce_complex z) {
    const int flip = z.im > 0.0;
    const ce_complex w = flip ? ce_make(-z.re, -z.im) : z;
    ce_complex root = ce_sqrt(ce_make(1.0 - (w.re * w.re - w.im * w.im), -2.0 * w.re * w.im));
    ce_complex logarithm = ce_log(ce_make(-w.im + root.re, w.re + root.im), NULL);
    const ce_complex res = ce_make(logarithm.im, -logarithm.re);
    return flip ? ce_make(-res.re, -res.im) : res;
}

static ce_complex ce_atan(ce_complex z) {
    ce_complex upper = ce_log(ce_make(1.0 - z.im, z.re), NULL);
    ce_complex lower = ce_log(ce_make(1.0 + z.im, -z.re), NULL);
    return ce_make((upper.im - lower.im) * 0.5, -(upper.re - lower.re) * 0.5);
}

static const double ce_lanczos[] = {
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7
};

static ce_complex ce_log_sin_pi(ce_complex z) {
    const double ay = fabs(z.im);
    const double xr = z.re - 2.0 * floor(z.re * 0.5);
    if (ay > 15.0) {
        const double re = CE_PI * ay - 0.693147180559945309417;
        double im = z.im > 0.0 ? (0.5 * CE_PI - CE_PI * xr) : (-0.5 * CE_PI + CE_PI * xr);
        im = remainder(im, 2.0 * CE_PI);
        return ce_make(re, im);
    }
    const double px = CE_PI * xr;
    const double py = CE_PI * z.im;
    const ce_complex sine = ce_make(sin(px) * cosh(py), cos(px) * sinh(py));
    return ce_log(sine, NULL);
}

static ce_complex ce_log_gamma(ce_complex z) {
    if (z.re < 0.5) {
        ce_complex reflected = ce_log_gamma(ce_make(1.0 - z.re, -z.im));
        ce_complex sine_log = ce_log_sin_pi(z);
        return ce_make(log(CE_PI) - sine_log.re - reflected.re, -sine_log.im - reflected.im);
    }
    ce_complex zm = ce_make(z.re - 1.0, z.im);
    ce_complex sum = ce_make(ce_lanczos[0], 0.0);
    for (uint32_t k = 1; k < sizeof(ce_lanczos) / sizeof(ce_lanczos[0]); ++k) {
        sum = ce_add(sum, ce_div(ce_make(ce_lanczos[k], 0.0), ce_make(zm.re + k, zm.im)));
    }
    ce_complex t = ce_make(z.re + 6.5, z.im);
    ce_complex log_t = ce_log(t, NULL);
    ce_complex log_sum = ce_log(sum, NULL);
    ce_complex product = ce_mul(ce_make(z.re - 0.5, z.im), log_t);
    return ce_make(log(2.5066282746310005024) + product.re - t.re + log_sum.re,
                   product.im - t.im + log_sum.im);
}

static ce_complex ce_gamma(ce_complex z) {
    if (!isfinite(z.re) || !isfinite(z.im)) return ce_make(NAN, NAN);
    if (z.im == 0.0 && z.re <= 0.0 && floor(z.re) == z.re) return ce_make(NAN, NAN);
    const ce_complex lg = ce_log_gamma(z);
    if (z.im == 0.0) {
        const double mag = exp(lg.re);
        return ce_make(cos(lg.im) < 0.0 ? -mag : mag, 0.0);
    }
    return ce_exp(lg);
}

/* Hankel asymptotic expansion for J_nu(z) with Re(z) >= 0 and large |z| (DLMF 10.17.3). */
static ce_complex ce_bessel_hankel(ce_complex z, ce_complex order) {
    const ce_complex mu = ce_mul(ce_make(4.0, 0.0), ce_mul(order, order));
    const ce_complex inv8z = ce_div(ce_make(0.125, 0.0), z);
    ce_complex p = ce_make(1.0, 0.0), q = ce_make(0.0, 0.0), term = ce_make(1.0, 0.0);
    double prev_mag = 1.0;
    for (uint32_t k = 1u; k <= 32u; ++k) {
        const double odd = (double)(2u * k - 1u);
        const ce_complex num = ce_make(mu.re - odd * odd, mu.im);
        const ce_complex next = ce_div(ce_mul(ce_mul(term, num), inv8z), ce_make((double)k, 0.0));
        const double mag = hypot(next.re, next.im);
        if (!isfinite(mag) || (k > 2u && mag > prev_mag)) break;
        term = next;
        prev_mag = mag;
        const double sgn = ((k >> 1u) & 1u) ? -1.0 : 1.0;
        if (k & 1u) { q.re += sgn * term.re; q.im += sgn * term.im; }
        else { p.re += sgn * term.re; p.im += sgn * term.im; }
        if (mag <= 1e-15) break;
    }
    const ce_complex omega = ce_make(
        z.re - 0.5 * CE_PI * order.re - 0.25 * CE_PI,
        z.im - 0.5 * CE_PI * order.im
    );
    const ce_complex scale = ce_sqrt(ce_div(ce_make(2.0 / CE_PI, 0.0), z));
    return ce_mul(scale, ce_sub(ce_mul(p, ce_cos(omega)), ce_mul(q, ce_sin(omega))));
}

static ce_complex ce_bessel(ce_complex z, ce_complex order, const ce_function_config *config) {
    if (fabs(order.im) < 1e-14 && floor(order.re) == order.re && order.re < 0.0) {
        const double sign = fmod(fabs(order.re), 2.0) ? -1.0 : 1.0;
        ce_complex value = ce_bessel(z, ce_make(-order.re, 0.0), config);
        return ce_make(sign * value.re, sign * value.im);
    }
    if (z.re == 0.0 && z.im == 0.0) {
        if (order.re == 0.0 && order.im == 0.0) return ce_make(1.0, 0.0);
        return order.re > 0.0 ? ce_make(0.0, 0.0) : ce_make(NAN, NAN);
    }
    const double z_abs = hypot(z.re, z.im);
    const double nu_sq = order.re * order.re + order.im * order.im;
    if (z_abs >= 18.0 + 0.35 * nu_sq) {
        if (z.re < 0.0) {
            const ce_complex zp = ce_make(-z.re, -z.im);
            const ce_complex phase = ce_exp(ce_mul(order, ce_sub(ce_log(z, config), ce_log(zp, NULL))));
            return ce_mul(phase, ce_bessel_hankel(zp, order));
        }
        return ce_bessel_hankel(z, order);
    }
    ce_complex half_log = ce_log(ce_make(z.re * 0.5, z.im * 0.5), config);
    ce_complex log_gamma = ce_log_gamma(ce_make(order.re + 1.0, order.im));
    ce_complex term = ce_exp(ce_sub(ce_mul(order, half_log), log_gamma));
    ce_complex sum = term;
    double max_term = hypot(term.re, term.im);
    ce_complex step = ce_make(-(z.re * z.re - z.im * z.im) * 0.25, -z.re * z.im * 0.5);
    int converged = 0;
    for (uint32_t k = 0; k < 160; ++k) {
        ce_complex denominator = ce_make((k + 1.0) * (k + 1.0 + order.re), (k + 1.0) * order.im);
        term = ce_div(ce_mul(term, step), denominator);
        sum = ce_add(sum, term);
        if (!isfinite(sum.re) || !isfinite(sum.im)) return ce_make(NAN, NAN);
        const double tm = hypot(term.re, term.im);
        if (tm > max_term) max_term = tm;
        if (tm <= 1e-14 * fmax(1.0, hypot(sum.re, sum.im))) { converged = 1; break; }
    }
    if (!converged || max_term > 1e12 * fmax(1.0, hypot(sum.re, sum.im))) return ce_make(NAN, NAN);
    return sum;
}

static double ce_zeta_log_table[513] = {0};
static int ce_zeta_log_table_initialized = 0;

static void ce_ensure_zeta_log_table(void) {
    if (ce_zeta_log_table_initialized) return;
    for (uint32_t i = 1; i <= 512; ++i) {
        ce_zeta_log_table[i] = log((double)i);
    }
    ce_zeta_log_table_initialized = 1;
}

/* Euler-Maclaurin summation for Re(s) >= 0.5: 15-digit accuracy with zero alternating-weight cancellation. */
static const double ce_zeta_em_coeffs[8] = {
     1.0 / 12.0,
    -1.0 / 720.0,
     1.0 / 30240.0,
    -1.0 / 1209600.0,
     1.0 / 47900160.0,
    -691.0 / 1307674368000.0,
     1.0 / 74724249600.0,
    -3617.0 / 10670622842880000.0
};

static ce_complex ce_zeta_euler_maclaurin(ce_complex s) {
    const double dr = s.re - 1.0;
    if (dr * dr + s.im * s.im < 1e-28) return ce_make(INFINITY, NAN);
    ce_ensure_zeta_log_table();

    uint32_t M = (uint32_t)ceil(1.25 * fabs(s.im) + 12.0);
    if (M < 14u) M = 14u;
    if (M > 512u) M = 512u;

    ce_complex sum = ce_make(0.0, 0.0);
    for (uint32_t n = 1u; n < M; ++n) {
        const double ln = ce_zeta_log_table[n];
        const double mag = exp(-s.re * ln);
        const double ang = -s.im * ln;
        sum.re += mag * cos(ang);
        sum.im += mag * sin(ang);
    }

    const double lnM = ce_zeta_log_table[M];
    const double magM = exp(-s.re * lnM);
    const double angM = -s.im * lnM;
    const ce_complex m_neg_s = ce_make(magM * cos(angM), magM * sin(angM));
    const ce_complex m_one_minus_s = ce_make(m_neg_s.re * M, m_neg_s.im * M);

    /* + M^(1-s) / (s-1) + 0.5 * M^(-s) */
    sum = ce_add(sum, ce_div(m_one_minus_s, ce_make(s.re - 1.0, s.im)));
    sum.re += 0.5 * m_neg_s.re;
    sum.im += 0.5 * m_neg_s.im;

    /* Bernoulli asymptotic tail: sum_{k=1..8} (B_{2k}/(2k)!) * s(s+1)..(s+2k-2) * M^(1-s-2k) */
    const double invM = 1.0 / (double)M;
    const double invM2 = invM * invM;
    ce_complex term = ce_mul(s, ce_make(m_neg_s.re * invM, m_neg_s.im * invM));
    for (uint32_t k = 0u; k < 8u; ++k) {
        const double c = ce_zeta_em_coeffs[k];
        sum.re += c * term.re;
        sum.im += c * term.im;
        if (k < 7u) {
            const double j1 = (double)(2u * k + 1u);
            const double j2 = (double)(2u * k + 2u);
            term = ce_mul(term, ce_mul(ce_make(s.re + j1, s.im), ce_make(s.re + j2, s.im)));
            term.re *= invM2;
            term.im *= invM2;
        }
    }
    return sum;
}

static ce_complex ce_zeta_ac(ce_complex s) {
    if (!isfinite(s.re) || !isfinite(s.im)) return ce_make(NAN, NAN);
    if (s.re >= 0.5) return ce_zeta_euler_maclaurin(s);
    if (s.re == 0.0 && s.im == 0.0) return ce_make(-0.5, 0.0);
    if (s.im == 0.0 && s.re < 0.0 && s.re == 2.0 * round(s.re * 0.5)) return ce_make(0.0, 0.0);
    /* Exact log-space Riemann functional equation: zeta(s) = 2^s * pi^(s-1) * sin(pi*s/2) * Gamma(1-s) * zeta(1-s) */
    const ce_complex one_minus_s = ce_make(1.0 - s.re, -s.im);
    const ce_complex zeta_ref = ce_zeta_euler_maclaurin(one_minus_s);
    const ce_complex lg = ce_log_gamma(one_minus_s);
    const ce_complex lsin = ce_log_sin_pi(ce_make(0.5 * s.re, 0.5 * s.im));
    const double ln2 = 0.693147180559945309417;
    const double lnpi = 1.14472988584940017414;
    const ce_complex log_pref = ce_make(
        s.re * ln2 + (s.re - 1.0) * lnpi + lg.re + lsin.re,
        s.im * ln2 + s.im * lnpi + lg.im + lsin.im
    );
    const ce_complex pref = ce_exp(log_pref);
    if (!isfinite(pref.re) || !isfinite(pref.im)) return ce_make(NAN, NAN);
    return ce_mul(pref, zeta_ref);
}

static ce_complex ce_polynomial(ce_complex z, const ce_function_config *config) {
    ce_complex value = ce_make(0.0, 0.0);
    if (!config || !config->polynomial || !config->polynomial_count) return value;
    for (uint32_t k = config->polynomial_count; k-- > 0;) {
        value = ce_add(ce_mul(value, z), config->polynomial[k]);
    }
    return value;
}

static ce_complex ce_exp_at_base(ce_complex z, ce_complex base) {
    if (base.re == 0.0 && base.im == 0.0) return ce_make(NAN, NAN);
    if (base.im == 0.0 && fabs(base.re - 2.71828182845904523536) < 1e-12) {
        return ce_exp(z);
    }
    return ce_exp(ce_mul(z, ce_make(ce_log_hypot(base.re, base.im), atan2(base.im, base.re))));
}

enum ce_expression_opcode {
    CE_EXPR_CONST = 0,
    CE_EXPR_Z,
    CE_EXPR_C,
    CE_EXPR_ADD,
    CE_EXPR_SUB,
    CE_EXPR_MUL,
    CE_EXPR_DIV,
    CE_EXPR_POW,
    CE_EXPR_NEGATE,
    CE_EXPR_CALL,
    CE_EXPR_CONJUGATE,
    CE_EXPR_ABS,
    CE_EXPR_ARG,
    CE_EXPR_REAL,
    CE_EXPR_IMAGINARY,
    CE_EXPR_SQRT = 41
};

static int ce_eval_expression(const ce_function_config *config, ce_complex z, ce_complex c,
                              ce_complex *result) {
    if (!config->expression || !config->expression_count) {
        *result = z;
        return 1;
    }
    ce_complex stack[128];
    uint32_t size = 0;
    for (uint32_t i = 0; i < config->expression_count; ++i) {
        const ce_expression_instruction *instruction = &config->expression[i];
        ce_complex left, right;
        switch (instruction->opcode) {
            case CE_EXPR_CONST:
                if (size == 128) return 0;
                stack[size++] = instruction->value;
                break;
            case CE_EXPR_Z:
                if (size == 128) return 0;
                stack[size++] = z;
                break;
            case CE_EXPR_C:
                if (size == 128) return 0;
                stack[size++] = c;
                break;
            case CE_EXPR_NEGATE:
                if (!size) return 0;
                stack[size - 1].re = -stack[size - 1].re;
                stack[size - 1].im = -stack[size - 1].im;
                break;
            case CE_EXPR_CONJUGATE:
                if (!size) return 0;
                stack[size - 1].im = -stack[size - 1].im;
                break;
            case CE_EXPR_ABS:
                if (!size) return 0;
                stack[size - 1] = ce_make(hypot(stack[size - 1].re, stack[size - 1].im), 0.0);
                break;
            case CE_EXPR_ARG:
                if (!size) return 0;
                stack[size - 1] = ce_make(atan2(stack[size - 1].im, stack[size - 1].re), 0.0);
                break;
            case CE_EXPR_REAL:
                if (!size) return 0;
                stack[size - 1].im = 0.0;
                break;
            case CE_EXPR_IMAGINARY:
                if (!size) return 0;
                stack[size - 1].re = stack[size - 1].im;
                stack[size - 1].im = 0.0;
                break;
            case CE_EXPR_SQRT:
                if (!size) return 0;
                stack[size - 1] = ce_pow(stack[size - 1], ce_make(0.5, 0.0));
                break;
            case CE_EXPR_CALL:
                if (!size || instruction->argument == CE_FN_ALGEBRAIC) return 0;
                stack[size - 1] = ce_eval_function(instruction->argument, stack[size - 1], c, config);
                break;
            default:
                if (size < 2) return 0;
                right = stack[--size];
                left = stack[size - 1];
                if (instruction->opcode == CE_EXPR_ADD) stack[size - 1] = ce_add(left, right);
                else if (instruction->opcode == CE_EXPR_SUB) stack[size - 1] = ce_sub(left, right);
                else if (instruction->opcode == CE_EXPR_MUL) stack[size - 1] = ce_mul(left, right);
                else if (instruction->opcode == CE_EXPR_DIV) stack[size - 1] = ce_div(left, right);
                else if (instruction->opcode == CE_EXPR_POW) stack[size - 1] = ce_pow(left, right);
                else return 0;
                break;
        }
    }
    if (size != 1) return 0;
    *result = stack[0];
    return isfinite(result->re) && isfinite(result->im);
}

static int ce_complex_is(ce_complex value, double re, double im) {
    return value.re == re && value.im == im;
}

static int ce_plain_algebraic_factor(const ce_algebraic_factor *factor) {
    return factor->chained_function_id < 0 && !factor->flags && factor->power == 1.0;
}

static int ce_identity_polynomial(const ce_function_config *function) {
    return function->polynomial && function->polynomial_count == 2u &&
        ce_complex_is(function->polynomial[0], 0.0, 0.0) &&
        ce_complex_is(function->polynomial[1], 1.0, 0.0);
}

static int ce_classify_newton_cubic(const ce_function_config *function) {
    if (!ce_identity_polynomial(function) || function->algebraic_term_count != 2u) return 0;
    int found_linear = 0, found_inverse_square = 0;
    for (uint32_t index = 0; index < 2u; ++index) {
        const ce_algebraic_term *term = &function->algebraic_terms[index];
        if (term->factor_count != 1u || term->factor_offset >= function->algebraic_factor_count) return 0;
        const ce_algebraic_factor *factor = &function->algebraic_factors[term->factor_offset];
        if (factor->function_id != CE_FN_POLYNOMIAL || factor->chained_function_id >= 0) return 0;
        if (!factor->flags && factor->power == 1.0 && ce_complex_is(term->coefficient, 2.0 / 3.0, 0.0)) {
            found_linear = 1;
        } else if (factor->flags == 1u && factor->power == 2.0 &&
                   ce_complex_is(term->coefficient, 1.0 / 3.0, 0.0)) {
            found_inverse_square = 1;
        } else return 0;
    }
    return found_linear && found_inverse_square;
}

static uint32_t ce_classify_map_kernel(ce_map_config *config) {
    if (!config) return CE_MAP_KERNEL_GENERIC;
    config->kernel_polynomial_scale = ce_make(0.0, 0.0);
    config->kernel_parameter_scale = ce_make(0.0, 0.0);
    config->kernel_constant = ce_make(0.0, 0.0);
    if (config->function_id != CE_FN_ALGEBRAIC || config->dynamic_source_count ||
        config->use_taylor || config->derivative || config->function.expression_count ||
        !config->function.algebraic_term_count || !config->function.algebraic_terms ||
        (config->function.algebraic_factor_count && !config->function.algebraic_factors)) {
        return CE_MAP_KERNEL_GENERIC;
    }
    const ce_function_config *function = &config->function;
    if (ce_classify_newton_cubic(function)) return CE_MAP_KERNEL_NEWTON_CUBIC;

    if (function->algebraic_term_count == 1u) {
        const ce_algebraic_term *term = &function->algebraic_terms[0];
        if (term->factor_count == 1u && term->factor_offset < function->algebraic_factor_count) {
            const ce_algebraic_factor *factor = &function->algebraic_factors[term->factor_offset];
            if (ce_plain_algebraic_factor(factor) && factor->function_id != CE_FN_C &&
                factor->function_id != CE_FN_ALGEBRAIC && factor->function_id != CE_FN_IDENTITY) {
                return CE_MAP_KERNEL_DIRECT_FUNCTION;
            }
        }
    }

    int has_polynomial = 0;
    for (uint32_t index = 0; index < function->algebraic_term_count; ++index) {
        const ce_algebraic_term *term = &function->algebraic_terms[index];
        if (!term->factor_count) {
            config->kernel_constant = ce_add(config->kernel_constant, term->coefficient);
            continue;
        }
        if (term->factor_count != 1u || term->factor_offset >= function->algebraic_factor_count) {
            has_polynomial = -1;
            break;
        }
        const ce_algebraic_factor *factor = &function->algebraic_factors[term->factor_offset];
        if (!ce_plain_algebraic_factor(factor)) {
            has_polynomial = -1;
            break;
        }
        if (factor->function_id == CE_FN_POLYNOMIAL) {
            config->kernel_polynomial_scale = ce_add(config->kernel_polynomial_scale, term->coefficient);
            has_polynomial = 1;
        } else if (factor->function_id == CE_FN_C) {
            config->kernel_parameter_scale = ce_add(config->kernel_parameter_scale, term->coefficient);
        } else {
            has_polynomial = -1;
            break;
        }
    }
    if (has_polynomial > 0) {
        if (function->polynomial_count == 3u &&
            ce_complex_is(function->polynomial[0], 0.0, 0.0) &&
            ce_complex_is(function->polynomial[1], 0.0, 0.0) &&
            ce_complex_is(function->polynomial[2], 1.0, 0.0) &&
            ce_complex_is(config->kernel_polynomial_scale, 1.0, 0.0) &&
            ce_complex_is(config->kernel_parameter_scale, 1.0, 0.0) &&
            ce_complex_is(config->kernel_constant, 0.0, 0.0)) {
            return CE_MAP_KERNEL_QUADRATIC_PARAMETER;
        }
        return CE_MAP_KERNEL_POLYNOMIAL_PARAMETER;
    }

    config->kernel_parameter_scale = ce_make(0.0, 0.0);
    config->kernel_constant = ce_make(0.0, 0.0);
    if (ce_identity_polynomial(function)) {
        int has_laurent_term = 0;
        for (uint32_t index = 0; index < function->algebraic_term_count; ++index) {
            const ce_algebraic_term *term = &function->algebraic_terms[index];
            if (!term->factor_count) {
                config->kernel_constant = ce_add(config->kernel_constant, term->coefficient);
                continue;
            }
            if (term->factor_count != 1u || term->factor_offset >= function->algebraic_factor_count) return CE_MAP_KERNEL_GENERIC;
            const ce_algebraic_factor *factor = &function->algebraic_factors[term->factor_offset];
            if (ce_plain_algebraic_factor(factor) && factor->function_id == CE_FN_C) {
                config->kernel_parameter_scale = ce_add(config->kernel_parameter_scale, term->coefficient);
                continue;
            }
            if (factor->function_id != CE_FN_POLYNOMIAL || factor->chained_function_id >= 0 ||
                (factor->flags & ~1u) || factor->power < 0.0 || factor->power > 2147483647.0 ||
                floor(factor->power) != factor->power) return CE_MAP_KERNEL_GENERIC;
            has_laurent_term = 1;
        }
        if (has_laurent_term) return CE_MAP_KERNEL_LAURENT_PARAMETER;
    }
    return CE_MAP_KERNEL_GENERIC;
}

void ce_prepare_map_config(ce_map_config *config) {
    if (config) config->kernel_kind = ce_classify_map_kernel(config);
}

static ce_complex ce_eval_algebraic(ce_complex input, ce_complex c, const ce_function_config *config) {
    if (!config->algebraic_terms || !config->algebraic_term_count ||
        (config->algebraic_factor_count && !config->algebraic_factors)) return ce_make(NAN, NAN);
    ce_complex z;
    if (!ce_eval_expression(config, input, c, &z)) return ce_make(NAN, NAN);
    ce_complex sum = ce_make(0.0, 0.0);
    for (uint32_t term_index = 0; term_index < config->algebraic_term_count; ++term_index) {
        const ce_algebraic_term *term = &config->algebraic_terms[term_index];
        if (term->factor_offset > config->algebraic_factor_count ||
            term->factor_count > config->algebraic_factor_count - term->factor_offset) return ce_make(NAN, NAN);
        ce_complex value = term->coefficient;
        const int is_coeff_one = (term->coefficient.re == 1.0 && term->coefficient.im == 0.0);
        for (uint32_t factor_index = 0; factor_index < term->factor_count; ++factor_index) {
            const ce_algebraic_factor *factor = &config->algebraic_factors[term->factor_offset + factor_index];
            ce_complex argument = z;
            if (factor->chained_function_id >= 0) {
                argument = ce_eval_function((uint32_t)factor->chained_function_id, argument, c, config);
            }
            ce_complex factor_value = ce_eval_function(factor->function_id, argument, c, config);
            if (factor->power != 1.0) factor_value = ce_pow(factor_value, ce_make(factor->power, 0.0));
            if (factor->flags & 1u) factor_value = ce_div(ce_make(1.0, 0.0), factor_value);
            if (factor->flags & 2u) {
                factor_value = ce_div(ce_log(factor_value, config), ce_log(config->log_base, NULL));
            }
            if (factor->flags & 4u) factor_value = ce_exp_at_base(factor_value, config->exp_base);
            if (factor_index == 0 && is_coeff_one) {
                value = factor_value;
            } else {
                value = ce_mul(value, factor_value);
            }
        }
        if (!isfinite(value.re) || !isfinite(value.im)) return ce_make(NAN, NAN);
        sum = ce_add(sum, value);
    }
    return sum;
}

ce_complex ce_eval_function(uint32_t function_id, ce_complex z, ce_complex c,
                            const ce_function_config *config) {
    if (!config) return ce_make(NAN, NAN);
    switch (function_id) {
        case CE_FN_C: return c;
        case CE_FN_COS: return ce_cos(z);
        case CE_FN_SIN: return ce_sin(z);
        case CE_FN_TAN: return ce_tan(z);
        case CE_FN_SEC: return ce_sec(z);
        case CE_FN_EXP: return ce_exp_at_base(z, config->exp_base);
        case CE_FN_LN: {
            if (config->log_base.re == 0.0 && config->log_base.im == 0.0) return ce_make(NAN, NAN);
            ce_complex numerator = ce_log(z, config);
            ce_complex denominator = ce_log(config->log_base, NULL);
            if (!isfinite(denominator.re) || !isfinite(denominator.im) ||
                (denominator.re == 0.0 && denominator.im == 0.0)) return ce_make(NAN, NAN);
            return ce_div(numerator, denominator);
        }
        case CE_FN_SINH: return ce_sinh(z);
        case CE_FN_TANH: return ce_tanh(z);
        case CE_FN_ASIN: return ce_asin(z);
        case CE_FN_ATAN: return ce_atan(z);
        case CE_FN_GAMMA: return ce_gamma(z);
        case CE_FN_LOG_GAMMA: return ce_log_gamma(z);
        case CE_FN_BESSEL: return ce_bessel(z, config->bessel_order, config);
        case CE_FN_POWER: {
            const double p = config->fractional_power;
            if (isfinite(p) && floor(p) == p && fabs(p) <= 9007199254740991.0) {
                return ce_pow_integer(z, (int64_t)p);
            }
            if (z.re == 0.0 && z.im == 0.0) return p > 0.0 ? ce_make(0.0, 0.0) : ce_make(NAN, NAN);
            return ce_exp(ce_mul(ce_make(p, 0.0), ce_log(z, config)));
        }
        case CE_FN_MOBIUS: return ce_div(ce_add(ce_mul(config->mobius_a, z), config->mobius_b),
                                        ce_add(ce_mul(config->mobius_c, z), config->mobius_d));
        case CE_FN_ZETA:
            if (!config->zeta_continuation) {
                if (z.re <= 1.0) return ce_make(NAN, NAN);
                return ce_zeta_ac(z);
            }
            return ce_zeta_ac(z);
        case CE_FN_POLYNOMIAL: return ce_polynomial(z, config);
        case CE_FN_ALGEBRAIC: return ce_eval_algebraic(z, c, config);
        case CE_FN_IDENTITY: return z;
        default: return ce_make(NAN, NAN);
    }
}

ce_complex ce_eval_map_step(const ce_map_config *config, ce_complex current, ce_complex parameter) {
    if (config->kernel_kind == CE_MAP_KERNEL_DIRECT_FUNCTION) {
        const ce_algebraic_term *term = &config->function.algebraic_terms[0];
        const ce_algebraic_factor *factor = &config->function.algebraic_factors[term->factor_offset];
        return ce_mul(term->coefficient,
                      ce_eval_function(factor->function_id, current, parameter, &config->function));
    }
    if (config->kernel_kind == CE_MAP_KERNEL_QUADRATIC_PARAMETER) {
        return ce_make(
            current.re * current.re - current.im * current.im + parameter.re,
            2.0 * current.re * current.im + parameter.im
        );
    }
    if (config->kernel_kind == CE_MAP_KERNEL_NEWTON_CUBIC) {
        const double square_re = current.re * current.re - current.im * current.im;
        const double square_im = 2.0 * current.re * current.im;
        const ce_complex inverse = ce_div(ce_make(1.0 / 3.0, 0.0), ce_make(square_re, square_im));
        return ce_make(
            (2.0 / 3.0) * current.re + inverse.re,
            (2.0 / 3.0) * current.im + inverse.im
        );
    }
    if (config->kernel_kind == CE_MAP_KERNEL_POLYNOMIAL_PARAMETER) {
        return ce_add(config->kernel_constant, ce_add(
            ce_mul(config->kernel_polynomial_scale, ce_polynomial(current, &config->function)),
            ce_mul(config->kernel_parameter_scale, parameter)
        ));
    }
    if (config->kernel_kind == CE_MAP_KERNEL_LAURENT_PARAMETER) {
        ce_complex sum = ce_add(config->kernel_constant, ce_mul(config->kernel_parameter_scale, parameter));
        const ce_function_config *function = &config->function;
        for (uint32_t index = 0; index < function->algebraic_term_count; ++index) {
            const ce_algebraic_term *term = &function->algebraic_terms[index];
            if (!term->factor_count) continue;
            const ce_algebraic_factor *factor = &function->algebraic_factors[term->factor_offset];
            if (factor->function_id == CE_FN_C) continue;
            int64_t exponent = (int64_t)factor->power;
            if (factor->flags & 1u) exponent = -exponent;
            sum = ce_add(sum, ce_mul(term->coefficient, ce_pow_integer(current, exponent)));
        }
        return sum;
    }
    return ce_eval_function(config->function_id, current, parameter, &config->function);
}

static int ce_valid(ce_complex value) {
    return isfinite(value.re) && isfinite(value.im);
}

static ce_complex ce_eval_taylor(const ce_map_config *config, ce_complex point) {
    if (!config->taylor_coefficients || !config->taylor_count) return ce_make(NAN, NAN);
    ce_complex delta = ce_sub(point, config->taylor_center);
    ce_complex value = ce_make(0.0, 0.0);
    for (uint32_t index = config->taylor_count; index-- > 0;) {
        value = ce_add(ce_mul(value, delta), config->taylor_coefficients[index]);
    }
    return value;
}

static ce_complex ce_eval_dynamic(const ce_map_config *config, ce_complex parameter,
                                  int32_t sheet,
                                  int *valid, ce_complex *point_values,
                                  ce_complex *term_values, uint8_t *errors,
                                  uint8_t *reduction_status, ce_complex *partial_values,
                                  double *partial_product_metadata, double product_metadata[6]) {
    *valid = 0;
    if (!config->dynamic_point_expression || !config->dynamic_point_count ||
        !config->dynamic_term_expression || !config->dynamic_term_count ||
        !config->dynamic_variables || !config->dynamic_variable_flags ||
        !config->dynamic_variable_count || !config->dynamic_source_count ||
        config->dynamic_variable_count > 256u || config->dynamic_reduction > 2u) {
        return ce_make(NAN, NAN);
    }
    ce_complex variables[256];
    ce_map_config base = *config;
    base.chain_count = 1u;
    base.zero_seed = 0u;
    base.chain_seed = ce_make(0.0, 0.0);
    base.derivative = 0u;
    base.dynamic_point_expression = NULL;
    base.dynamic_point_count = 0u;
    base.dynamic_term_expression = NULL;
    base.dynamic_term_count = 0u;
    base.dynamic_source_count = 0u;

    ce_complex final = config->dynamic_reduction == 2u
        ? ce_make(1.0, 0.0) : ce_make(0.0, 0.0);
    double compensation_re = 0.0, compensation_im = 0.0;
    double log_abs = 0.0, argument = 0.0;
    int product_zero = 0, product_finite = 1, stopped = 0, has_value = 0;

    for (uint32_t source = 0; source < config->dynamic_source_count; ++source) {
        memcpy(variables,
               config->dynamic_variables + (size_t)source * config->dynamic_variable_count,
               config->dynamic_variable_count * sizeof(ce_complex));
        for (uint32_t slot = 0; slot < config->dynamic_variable_count; ++slot) {
            const uint8_t flag = config->dynamic_variable_flags[slot];
            if (flag == 1u) variables[slot] = parameter;
            else if (flag == 2u) variables[slot] = ce_make(parameter.re, 0.0);
        }
        ce_complex point = ce_make(NAN, NAN), term = ce_make(NAN, NAN);
        uint8_t point_error = 0u, term_error = 0u;
        int point_ok = ce_evaluate_expression_one(
            &base, config->dynamic_point_expression, config->dynamic_point_count,
            variables, config->dynamic_variable_count, sheet, &point, &point_error
        );
        if (point_ok) {
            for (uint32_t slot = 0; slot < config->dynamic_variable_count; ++slot) {
                if (config->dynamic_variable_flags[slot] == 3u) {
                    variables[slot] = point;
                }
            }
            point_ok = ce_valid(point);
        }
        const int term_ok = point_ok && ce_evaluate_expression_one(
            &base, config->dynamic_term_expression, config->dynamic_term_count,
            variables, config->dynamic_variable_count, sheet, &term, &term_error
        ) && ce_valid(term);
        if (point_values) point_values[source] = point;
        if (term_values) term_values[source] = term;
        if (errors) errors[source] = point_ok ? term_error : (point_error ? point_error : 9u);

        if (stopped) {
            if (reduction_status) reduction_status[source] = 3u;
            if (partial_values) partial_values[source] = ce_make(NAN, NAN);
            if (partial_product_metadata) {
                for (uint32_t field = 0; field < 6u; ++field) partial_product_metadata[source * 6u + field] = NAN;
            }
            continue;
        }
        if (!term_ok) {
            if (config->dynamic_invalid_policy) {
                if (reduction_status) reduction_status[source] = 1u;
            } else {
                stopped = 1;
                if (reduction_status) reduction_status[source] = 2u;
            }
            if (partial_values) partial_values[source] = ce_make(NAN, NAN);
            if (partial_product_metadata) {
                for (uint32_t field = 0; field < 6u; ++field) partial_product_metadata[source * 6u + field] = NAN;
            }
            continue;
        }
        has_value = 1;
        if (reduction_status) reduction_status[source] = 0u;
        if (config->dynamic_reduction == 1u) {
            const double next_re = final.re + term.re;
            compensation_re += fabs(final.re) >= fabs(term.re)
                ? final.re - next_re + term.re : term.re - next_re + final.re;
            final.re = next_re;
            const double next_im = final.im + term.im;
            compensation_im += fabs(final.im) >= fabs(term.im)
                ? final.im - next_im + term.im : term.im - next_im + final.im;
            final.im = next_im;
            if (partial_values) partial_values[source] = ce_make(
                final.re + compensation_re, final.im + compensation_im
            );
        } else if (config->dynamic_reduction == 2u) {
            const double magnitude = hypot(term.re, term.im);
            if (magnitude == 0.0) {
                product_zero = 1;
                log_abs = -INFINITY;
                final = ce_make(0.0, 0.0);
            } else if (!isfinite(magnitude)) {
                product_finite = 0;
                final = ce_make(NAN, NAN);
            } else {
                log_abs += log(magnitude);
                argument += atan2(term.im, term.re);
                final = ce_mul(final, term);
            }
            if (partial_values) partial_values[source] = final;
            if (partial_product_metadata) {
                partial_product_metadata[source * 6u] = product_zero || !product_finite ? final.re : cos(argument);
                partial_product_metadata[source * 6u + 1u] = product_zero || !product_finite ? final.im : sin(argument);
                partial_product_metadata[source * 6u + 2u] = log_abs;
                partial_product_metadata[source * 6u + 3u] = argument;
                partial_product_metadata[source * 6u + 4u] = product_zero ? 1.0 : 0.0;
                partial_product_metadata[source * 6u + 5u] = product_finite ? 1.0 : 0.0;
            }
        } else {
            final = term;
            if (partial_values) partial_values[source] = term;
        }
    }
    if (config->dynamic_reduction == 1u) {
        final.re += compensation_re;
        final.im += compensation_im;
    }
    if (product_metadata) {
        product_metadata[0] = product_zero || !product_finite ? final.re : cos(argument);
        product_metadata[1] = product_zero || !product_finite ? final.im : sin(argument);
        product_metadata[2] = log_abs;
        product_metadata[3] = argument;
        product_metadata[4] = product_zero ? 1.0 : 0.0;
        product_metadata[5] = product_finite ? 1.0 : 0.0;
    }
    *valid = (has_value || config->dynamic_reduction != 0u) && ce_valid(final);
    return final;
}

#define CE_ORBIT_BITS 16u
#define CE_ORBIT_SLOTS (1u << CE_ORBIT_BITS)

typedef struct {
    uint64_t re_bits, im_bits;
    uint32_t gen, depth;
    ce_complex w;
    uint8_t valid, fixed;
} ce_orbit_entry;

static ce_orbit_entry ce_orbit_cache[CE_ORBIT_SLOTS];
static uint64_t ce_orbit_hash = 0u;
static uint32_t ce_orbit_gen = 0u;

static inline uint64_t ce_dbl_bits(double v) {
    if (v == 0.0) v = 0.0;
    uint64_t b;
    memcpy(&b, &v, sizeof(b));
    return b;
}

static uint64_t ce_fnv(uint64_t h, const void *data, size_t n) {
    const uint8_t *p = (const uint8_t *)data;
    for (size_t i = 0; i < n; ++i) h = (h ^ p[i]) * 0x100000001b3ULL;
    return h;
}

static uint64_t ce_map_base_hash(const ce_map_config *c) {
    uint64_t h = 0xcbf29ce484222325ULL;
    h = ce_fnv(h, &c->function_id, sizeof(c->function_id));
    h = ce_fnv(h, &c->zero_seed, sizeof(c->zero_seed));
    h = ce_fnv(h, &c->kernel_kind, sizeof(c->kernel_kind));
    h = ce_fnv(h, &c->chain_seed, sizeof(c->chain_seed));
    h = ce_fnv(h, &c->kernel_polynomial_scale, sizeof(c->kernel_polynomial_scale));
    h = ce_fnv(h, &c->kernel_parameter_scale, sizeof(c->kernel_parameter_scale));
    h = ce_fnv(h, &c->kernel_constant, sizeof(c->kernel_constant));
    h = ce_fnv(h, &c->function.exp_base, offsetof(ce_function_config, polynomial));
    h = ce_fnv(h, &c->function.fractional_power, offsetof(ce_function_config, algebraic_terms) - offsetof(ce_function_config, fractional_power));
    h = ce_fnv(h, &c->function.polynomial_count, sizeof(c->function.polynomial_count));
    if (c->function.polynomial) h = ce_fnv(h, c->function.polynomial, c->function.polynomial_count * sizeof(ce_complex));
    h = ce_fnv(h, &c->function.algebraic_term_count, sizeof(c->function.algebraic_term_count));
    if (c->function.algebraic_terms) h = ce_fnv(h, c->function.algebraic_terms, c->function.algebraic_term_count * sizeof(ce_algebraic_term));
    h = ce_fnv(h, &c->function.algebraic_factor_count, sizeof(c->function.algebraic_factor_count));
    if (c->function.algebraic_factors) h = ce_fnv(h, c->function.algebraic_factors, c->function.algebraic_factor_count * sizeof(ce_algebraic_factor));
    h = ce_fnv(h, &c->function.expression_count, sizeof(c->function.expression_count));
    if (c->function.expression) h = ce_fnv(h, c->function.expression, c->function.expression_count * sizeof(ce_expression_instruction));
    if (c->use_taylor) {
        h = ce_fnv(h, &c->use_taylor, sizeof(c->use_taylor));
        h = ce_fnv(h, &c->taylor_center, sizeof(c->taylor_center));
        h = ce_fnv(h, &c->taylor_radius_sq, sizeof(c->taylor_radius_sq));
        h = ce_fnv(h, &c->taylor_count, sizeof(c->taylor_count));
        if (c->taylor_coefficients) h = ce_fnv(h, c->taylor_coefficients, c->taylor_count * sizeof(ce_complex));
    }
    return h;
}

static void ce_orbit_prepare(const ce_map_config *config) {
    if (config->dynamic_source_count) return;
    const uint64_t h = ce_map_base_hash(config);
    if (h != ce_orbit_hash || !ce_orbit_gen) {
        ce_orbit_hash = h;
        if (++ce_orbit_gen == 0u) { memset(ce_orbit_cache, 0, sizeof(ce_orbit_cache)); ce_orbit_gen = 1u; }
    }
}

static ce_complex ce_eval_map_point(const ce_map_config *config, ce_complex point, int *valid) {
    const uint32_t count = config->chain_count;
    ce_orbit_entry *slot = NULL;
    uint64_t rb = 0u, ib = 0u;
    uint32_t start = 0u;
    ce_complex cur = config->zero_seed ? config->chain_seed : point;
    const uint32_t gen = !config->dynamic_source_count ? ce_orbit_gen : 0u;

    if (gen && isfinite(point.re) && isfinite(point.im)) {
        rb = ce_dbl_bits(point.re); ib = ce_dbl_bits(point.im);
        uint64_t k = (rb ^ ((ib << 29) | (ib >> 35))) * 0x9e3779b97f4a7c15ULL;
        slot = &ce_orbit_cache[(uint32_t)((k ^ (k >> 32)) & (CE_ORBIT_SLOTS - 1u))];
        if (slot->gen == gen && slot->re_bits == rb && slot->im_bits == ib) {
            if (slot->depth == count) { *valid = slot->valid; return slot->valid ? slot->w : ce_make(NAN, NAN); }
            if (slot->depth < count) {
                if (!slot->valid) { *valid = 0; return ce_make(NAN, NAN); }
                if (slot->fixed) { *valid = 1; return slot->w; }
                start = slot->depth;
                cur = slot->w;
            }
        }
    }

    int ok = 1, fixed = 0;
    for (uint32_t i = start; i < count; ++i) {
        const ce_complex prev = cur;
        if (config->use_taylor) {
            const double dr = cur.re - config->taylor_center.re, di = cur.im - config->taylor_center.im;
            if (isfinite(config->taylor_radius_sq) && dr * dr + di * di > config->taylor_radius_sq * 1.000001) {
                ok = 0; break;
            }
            cur = ce_eval_taylor(config, cur);
            if (!ce_valid(cur)) { ok = 0; break; }
        } else if (config->dynamic_source_count) {
            int step_ok = 0;
            cur = ce_eval_dynamic(config, cur, 0, &step_ok, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            if (!step_ok) { ok = 0; break; }
        } else {
            cur = ce_eval_map_step(config, cur, point);
            if (!ce_valid(cur)) { ok = 0; break; }
        }
        if (cur.re == prev.re && cur.im == prev.im) { fixed = 1; break; }
    }
    if (slot && gen == ce_orbit_gen) {
        *slot = (ce_orbit_entry){ rb, ib, gen, count, ok ? cur : ce_make(NAN, NAN), (uint8_t)ok, (uint8_t)fixed };
    }
    *valid = ok;
    return ok ? cur : ce_make(NAN, NAN);
}

int32_t ce_evaluate_dynamic(const ce_map_config *config, double parameter_re, double parameter_im,
                            ce_complex *point_values, ce_complex *term_values,
                            uint8_t *errors, uint8_t *reduction_status,
                            ce_complex *partial_values, double *partial_product_metadata,
                            ce_complex *final_value,
                            double product_metadata[6]) {
    if (!config || !config->chain_count || config->chain_count > 3000u ||
        !point_values || !term_values || !errors || !reduction_status ||
        !partial_values || !final_value || !product_metadata) return -1;
    int valid = 0;
    *final_value = ce_eval_dynamic(
        config, ce_make(parameter_re, parameter_im), 0, &valid, point_values, term_values, errors,
        reduction_status, partial_values, partial_product_metadata, product_metadata
    );
    return valid ? 0 : 1;
}

static ce_complex ce_eval_map_derivative(const ce_map_config *config, ce_complex point,
                                         uint32_t order, int *valid) {
    if (!order) return ce_eval_map_point(config, point, valid);
    const double multiplier = order > 1u ? 100.0 : 1.0;
    const double point_scale = fmax(fabs(point.re), fabs(point.im));
    double h = 1e-6 * multiplier * fmax(1.0, point_scale);
    int left_valid = 0, right_valid = 0;
    ce_complex left = ce_eval_map_derivative(
        config, ce_make(point.re - h, point.im), order - 1u, &left_valid
    );
    ce_complex right = ce_eval_map_derivative(
        config, ce_make(point.re + h, point.im), order - 1u, &right_valid
    );
    if ((!left_valid || !right_valid) && point_scale > 0.0 && point_scale < 1.0) {
        h = 1e-4 * multiplier * point_scale;
        left = ce_eval_map_derivative(config, ce_make(point.re - h, point.im), order - 1u, &left_valid);
        right = ce_eval_map_derivative(config, ce_make(point.re + h, point.im), order - 1u, &right_valid);
    }
    const ce_complex result = ce_make((right.re - left.re) * 0.5 / h,
                                      (right.im - left.im) * 0.5 / h);
    *valid = left_valid && right_valid && ce_valid(result);
    return result;
}

int32_t ce_evaluate_points(const ce_map_config *config, const ce_complex *input,
                           uint32_t count, ce_complex *output, uint8_t *valid) {
    if (!config || !input || !output || !config->chain_count || config->chain_count > 3000u ||
        config->derivative > 2u) return -1;
    ce_orbit_prepare(config);
    for (uint32_t i = 0; i < count; ++i) {
        int ok = 0;
        output[i] = ce_eval_map_derivative(config, input[i], config->derivative, &ok);
        if (valid) valid[i] = (uint8_t)ok;
    }
    return 0;
}

int32_t ce_evaluate_algebraic_points(const ce_map_config *config, const ce_complex *input,
                                     const ce_complex *parameters, uint32_t count,
                                     ce_complex *output, uint8_t *valid) {
    if (!config || !input || !parameters || !output || !config->chain_count || config->chain_count > 3000u ||
        config->function_id != CE_FN_ALGEBRAIC) return -1;
    const uint32_t chain_count = config->chain_count;
    for (uint32_t point = 0; point < count; ++point) {
        ce_complex current = config->zero_seed ? config->chain_seed : input[point];
        int ok = 1;
        for (uint32_t iteration = 0; iteration < chain_count; ++iteration) {
            const ce_complex previous = current;
            current = ce_eval_map_step(config, current, parameters[point]);
            if (!ce_valid(current)) { ok = 0; break; }
            if (current.re == previous.re && current.im == previous.im) break;
        }
        output[point] = ok ? current : ce_make(NAN, NAN);
        if (valid) valid[point] = (uint8_t)ok;
    }
    return 0;
}

static ce_complex ce_sheet_log(ce_complex z, int32_t sheet,
                               const ce_function_config *config) {
    ce_complex value = ce_log(z, config);
    value.im += CE_TWO_PI * sheet;
    return value;
}

static ce_complex ce_eval_function_sheet(uint32_t function_id, ce_complex z, ce_complex c,
                                         const ce_function_config *config, int32_t sheet);

static int ce_eval_expression_sheet(const ce_function_config *config, ce_complex z,
                                    ce_complex c, int32_t sheet, ce_complex *result) {
    if (!config->expression || !config->expression_count) {
        *result = z;
        return 1;
    }
    ce_complex stack[128];
    uint32_t size = 0;
    for (uint32_t index = 0; index < config->expression_count; ++index) {
        const ce_expression_instruction *instruction = &config->expression[index];
        ce_complex left, right;
        switch (instruction->opcode) {
            case CE_EXPR_CONST: if (size == 128u) return 0; stack[size++] = instruction->value; break;
            case CE_EXPR_Z: if (size == 128u) return 0; stack[size++] = z; break;
            case CE_EXPR_C: if (size == 128u) return 0; stack[size++] = c; break;
            case CE_EXPR_NEGATE:
                if (!size) return 0;
                stack[size - 1u].re = -stack[size - 1u].re;
                stack[size - 1u].im = -stack[size - 1u].im;
                break;
            case CE_EXPR_CONJUGATE: if (!size) return 0; stack[size - 1u].im = -stack[size - 1u].im; break;
            case CE_EXPR_ABS:
                if (!size) return 0;
                stack[size - 1u] = ce_make(hypot(stack[size - 1u].re, stack[size - 1u].im), 0.0);
                break;
            case CE_EXPR_ARG:
                if (!size) return 0;
                stack[size - 1u] = ce_make(ce_sheet_log(stack[size - 1u], sheet, config).im, 0.0);
                break;
            case CE_EXPR_REAL: if (!size) return 0; stack[size - 1u].im = 0.0; break;
            case CE_EXPR_IMAGINARY:
                if (!size) return 0;
                stack[size - 1u] = ce_make(stack[size - 1u].im, 0.0);
                break;
            case CE_EXPR_SQRT:
                if (!size) return 0;
                stack[size - 1u] = ce_exp(ce_mul(
                    ce_make(0.5, 0.0), ce_sheet_log(stack[size - 1u], sheet, config)
                ));
                break;
            case CE_EXPR_CALL:
                if (!size || instruction->argument == CE_FN_ALGEBRAIC) return 0;
                stack[size - 1u] = ce_eval_function_sheet(
                    instruction->argument, stack[size - 1u], c, config, sheet
                );
                break;
            default:
                if (size < 2u) return 0;
                right = stack[--size]; left = stack[size - 1u];
                if (instruction->opcode == CE_EXPR_ADD) stack[size - 1u] = ce_add(left, right);
                else if (instruction->opcode == CE_EXPR_SUB) stack[size - 1u] = ce_sub(left, right);
                else if (instruction->opcode == CE_EXPR_MUL) stack[size - 1u] = ce_mul(left, right);
                else if (instruction->opcode == CE_EXPR_DIV) stack[size - 1u] = ce_div(left, right);
                else if (instruction->opcode == CE_EXPR_POW) {
                    ce_complex logarithm = ce_sheet_log(left, sheet, config);
                    stack[size - 1u] = ce_exp(ce_mul(right, logarithm));
                } else return 0;
                break;
        }
    }
    if (size != 1u || !isfinite(stack[0].re) || !isfinite(stack[0].im)) return 0;
    *result = stack[0];
    return 1;
}

static ce_complex ce_eval_algebraic_sheet(ce_complex input, ce_complex c,
                                          const ce_function_config *config, int32_t sheet) {
    if (!config->algebraic_terms || !config->algebraic_term_count ||
        (config->algebraic_factor_count && !config->algebraic_factors)) return ce_make(NAN, NAN);
    ce_complex z;
    if (!ce_eval_expression_sheet(config, input, c, sheet, &z)) return ce_make(NAN, NAN);
    ce_complex sum = ce_make(0.0, 0.0);
    for (uint32_t term_index = 0; term_index < config->algebraic_term_count; ++term_index) {
        const ce_algebraic_term *term = &config->algebraic_terms[term_index];
        if (term->factor_offset > config->algebraic_factor_count ||
            term->factor_count > config->algebraic_factor_count - term->factor_offset) return ce_make(NAN, NAN);
        ce_complex value = term->coefficient;
        for (uint32_t factor_index = 0; factor_index < term->factor_count; ++factor_index) {
            const ce_algebraic_factor *factor = &config->algebraic_factors[term->factor_offset + factor_index];
            ce_complex argument = z;
            if (factor->chained_function_id >= 0) {
                argument = ce_eval_function_sheet(
                    (uint32_t)factor->chained_function_id, argument, c, config, sheet
                );
            }
            ce_complex factor_value = ce_eval_function_sheet(factor->function_id, argument, c, config, sheet);
            if (factor->power != 1.0) {
                if (floor(factor->power) == factor->power) {
                    factor_value = ce_pow(factor_value, ce_make(factor->power, 0.0));
                } else {
                    factor_value = ce_exp(ce_mul(
                        ce_make(factor->power, 0.0), ce_sheet_log(factor_value, sheet, config)
                    ));
                }
            }
            if (factor->flags & 1u) factor_value = ce_div(ce_make(1.0, 0.0), factor_value);
            if (factor->flags & 2u) {
                factor_value = ce_div(
                    ce_sheet_log(factor_value, sheet, config), ce_log(config->log_base, NULL)
                );
            }
            if (factor->flags & 4u) factor_value = ce_exp_at_base(factor_value, config->exp_base);
            value = ce_mul(value, factor_value);
        }
        if (!isfinite(value.re) || !isfinite(value.im)) return ce_make(NAN, NAN);
        sum = ce_add(sum, value);
    }
    return sum;
}

static ce_complex ce_eval_function_sheet(uint32_t function_id, ce_complex z, ce_complex c,
                                         const ce_function_config *config, int32_t sheet) {
    if (!sheet) return ce_eval_function(function_id, z, c, config);
    ce_complex principal = ce_eval_function(function_id, z, c, config);
    if (function_id == CE_FN_LN) {
        return ce_div(ce_sheet_log(z, sheet, config), ce_log(config->log_base, NULL));
    }
    if (function_id == CE_FN_POWER) {
        return ce_exp(ce_mul(
            ce_make(config->fractional_power, 0.0), ce_sheet_log(z, sheet, config)
        ));
    }
    if (function_id == CE_FN_ASIN) {
        const double sign = (llabs((long long)sheet) & 1ll) ? -1.0 : 1.0;
        return ce_make(sheet * CE_PI + sign * principal.re, sign * principal.im);
    }
    if (function_id == CE_FN_ATAN) return ce_make(principal.re + sheet * CE_PI, principal.im);
    if (function_id == CE_FN_LOG_GAMMA) return ce_make(principal.re, principal.im + sheet * CE_TWO_PI);
    if (function_id == CE_FN_BESSEL) {
        const ce_complex multiplier = ce_exp(ce_make(
            -sheet * CE_TWO_PI * config->bessel_order.im,
            sheet * CE_TWO_PI * config->bessel_order.re
        ));
        return ce_mul(principal, multiplier);
    }
    if (function_id == CE_FN_ALGEBRAIC) return ce_eval_algebraic_sheet(z, c, config, sheet);
    return principal;
}

int32_t ce_evaluate_sheets(const ce_map_config *config, const ce_complex *input,
                           const int32_t *sheets, uint32_t count,
                           ce_complex *output, uint8_t *valid) {
    if (!config || !input || !sheets || !output || !valid ||
        !config->chain_count || config->chain_count > 3000u) return -1;
    const uint32_t chain_count = config->chain_count;
    if (config->dynamic_source_count) {
        for (uint32_t point = 0; point < count; ++point) {
            ce_complex current = config->zero_seed ? config->chain_seed : input[point];
            int ok = 1;
            for (uint32_t iteration = 0; iteration < chain_count; ++iteration) {
                const ce_complex previous = current;
                current = ce_eval_dynamic(config, current, sheets[point], &ok, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
                if (!ok) break;
                if (current.re == previous.re && current.im == previous.im) break;
            }
            output[point] = ok ? current : ce_make(NAN, NAN);
            valid[point] = (uint8_t)ok;
        }
        return 0;
    }
    for (uint32_t point = 0; point < count; ++point) {
        ce_complex current = config->zero_seed ? config->chain_seed : input[point];
        int ok = 1;
        for (uint32_t iteration = 0; iteration < chain_count; ++iteration) {
            const ce_complex previous = current;
            current = ce_eval_function_sheet(
                config->function_id, current, input[point], &config->function, sheets[point]
            );
            ok = ce_valid(current);
            if (!ok) break;
            if (current.re == previous.re && current.im == previous.im) break;
        }
        output[point] = ok ? current : ce_make(NAN, NAN);
        valid[point] = (uint8_t)ok;
    }
    return 0;
}

static int ce_ray_crossing(ce_complex a, ce_complex b, double angle) {
    if (!ce_valid(a) || !ce_valid(b) || !isfinite(angle)) return 0;
    const double cosine = cos(angle), sine = sin(angle);
    const double ar = a.re * cosine + a.im * sine;
    const double ai = -a.re * sine + a.im * cosine;
    const double br = b.re * cosine + b.im * sine;
    const double bi = -b.re * sine + b.im * cosine;
    const double delta = bi - ai;
    const double scale = fmax(fmax(fabs(ar), fabs(ai)), fmax(fabs(br), fabs(bi)));
    if (delta == 0.0 || fabs(delta) <= scale * 1e-12) return 0;
    const double t = -ai / delta;
    if (t <= 0.0 || t > 1.0 || ar + (br - ar) * t <= 0.0) return 0;
    return delta > 0.0 ? 1 : -1;
}

int32_t ce_continuation_sheets(const ce_complex *path, uint32_t point_count, double cut_angle) {
    if (!path || point_count < 2u) return 0;
    int32_t sheet = 0;
    for (uint32_t segment = 1; segment < point_count; ++segment) {
        sheet += ce_ray_crossing(path[segment - 1u], path[segment], cut_angle);
    }
    return sheet;
}
