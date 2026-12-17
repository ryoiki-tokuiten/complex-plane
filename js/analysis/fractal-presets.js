const NONE_FACTOR_FLAGS = Object.freeze({
    chainedFunc: 'none',
    power: 1.0,
    reciprocal: false,
    log: false,
    exp: false
});

function complex(re, im = 0) {
    return { re, im };
}

function factor(func, options = null) {
    return { func, ...NONE_FACTOR_FLAGS, ...(options || {}) };
}

function term(coeff, factors) {
    return { coeff, factors };
}

const FRACTAL_PRESETS = Object.freeze({
    mandelbrot: Object.freeze({
        label: 'Mandelbrot',
        chainMode: 'zero_seed',
        chainSeed: complex(0),
        chainCount: 600,
        orbitColoringMode: 'escape',
        currentInputShape: 'empty_grid',
        domainPalette: 'arctic-fox',
        polynomialN: 2,
        polynomialCoeffs: Object.freeze([
            complex(0),
            complex(0),
            complex(1)
        ]),
        algebraicChainingTerms: Object.freeze([
            term(complex(1), [factor('polynomial')]),
            term(complex(1), [factor('c')])
        ])
    }),
    newton_fractal: Object.freeze({
        label: 'Newton Fractals',
        chainMode: 'recursion',
        chainSeed: complex(0),
        chainCount: 600,
        orbitColoringMode: 'attractor',
        currentInputShape: 'empty_grid',
        domainPalette: 'three-b1b-newton-deep',
        polynomialN: 1,
        polynomialCoeffs: Object.freeze([
            complex(0),
            complex(1)
        ]),
        algebraicChainingTerms: Object.freeze([
            term(complex(2 / 3), [factor('polynomial')]),
            term(complex(1 / 3), [factor('polynomial', { power: 2, reciprocal: true })])
        ])
    }),
    tan_sec: Object.freeze({
        label: 'tan(tan(...sec(z)))',
        chainMode: 'recursion',
        chainSeed: complex(0),
        chainCount: 55,
        orbitColoringMode: 'value',
        currentInputShape: 'empty_grid',
        domainPalette: 'arctic-frost',
        polynomialN: 1,
        polynomialCoeffs: Object.freeze([
            complex(0),
            complex(1)
        ]),
        algebraicChainingTerms: Object.freeze([
            term(complex(1), [factor('tan', { chainedFunc: 'sec' })])
        ])
    })
});

export function isFractalPresetKey(key) {
    return Object.prototype.hasOwnProperty.call(FRACTAL_PRESETS, key);
}

export function applyFractalPreset(runtimeState, key) {
    const preset = FRACTAL_PRESETS[key];
    if (!preset || !runtimeState) return null;

    Object.assign(runtimeState, {
        currentFunction: 'algebraic_chaining',
        currentFunctionPreset: key,
        laplaceModeEnabled: false,
        algebraicChainingEnabled: true,
        chainingEnabled: true,
        chainingMode: preset.chainMode,
        chainSeed: structuredClone(preset.chainSeed || complex(0)),
        chainCount: preset.chainCount,
        orbitColoringMode: preset.orbitColoringMode || 'value',
        domainColoringEnabled: true,
        currentInputShape: preset.currentInputShape,
        domainPalette: preset.domainPalette,
        polynomialN: preset.polynomialN,
        polynomialCoeffs: structuredClone(preset.polynomialCoeffs),
        algebraicChainingZExpr: 'z',
        algebraicChainingTerms: structuredClone(preset.algebraicChainingTerms)
    });

    return preset;
}
