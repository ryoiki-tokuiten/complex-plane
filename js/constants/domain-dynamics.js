const DOMAIN_COLOR_MAGNITUDE_MIN = 1e-30;
const DOMAIN_COLOR_MAGNITUDE_MAX = 1e30;
export const DOMAIN_COLOR_LOG_MAGNITUDE_MIN = Math.log(DOMAIN_COLOR_MAGNITUDE_MIN);
export const DOMAIN_COLOR_LOG_MAGNITUDE_MAX = Math.log(DOMAIN_COLOR_MAGNITUDE_MAX);
export const DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH = 3000;

export function normalizeDomainDynamicsChainCount(value) {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH) {
        throw new Error(`Domain-dynamics chain count must be an integer from 1 through ${DOMAIN_DYNAMICS_MAX_CHAIN_LENGTH}.`);
    }
    return count;
}
