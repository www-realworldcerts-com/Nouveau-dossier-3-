/**
 * Offline helpers for comparing what a storefront page renders against the
 * canonical course catalog price.
 *
 * The deployed storefront historically computed its displayed amount from the
 * course slug (`19 + fpn/10000`) instead of reading the price from the
 * catalog. These helpers make that defect detectable from a saved page, so the
 * check can run in CI without a live fetch.
 */

const SLUG_DERIVED_PRICE_RE = /\bfpn\b/i;
const SLUG_DERIVED_FORMULA_RE = /19\s*\+\s*(?:fpn|fp)\s*\/\s*10000/i;
const RENDERED_PRICE_RE = /\$\s*(\d+(?:\.\d{1,2})?)/g;

export function isSlugDerivedPrice(text) {
    const source = String(text ?? '');
    return SLUG_DERIVED_PRICE_RE.test(source) || SLUG_DERIVED_FORMULA_RE.test(source);
}

export function extractRenderedPrices(text) {
    const source = String(text ?? '');
    const out = [];
    for (const match of source.matchAll(RENDERED_PRICE_RE)) {
        const value = Number(match[1]);
        if (Number.isFinite(value)) out.push(value);
    }
    return out;
}

export function renderedPriceMatchesCatalog(text, catalogPriceCents) {
    if (catalogPriceCents === null || catalogPriceCents === undefined) return false;
    const catalogPrice = Number(catalogPriceCents) / 100;
    if (!Number.isFinite(catalogPrice)) return false;
    return extractRenderedPrices(text).includes(catalogPrice);
}

export function auditRenderedPrice({ text, catalogPriceCents }) {
    const catalogPrice = (catalogPriceCents === null || catalogPriceCents === undefined)
        ? null
        : Number(catalogPriceCents) / 100;
    const renderedPrices = extractRenderedPrices(text);
    const slugDerived = isSlugDerivedPrice(text);
    const priceMatches = Number.isFinite(catalogPrice) && renderedPrices.includes(catalogPrice);
    return {
        catalogPrice: Number.isFinite(catalogPrice) ? catalogPrice : null,
        renderedPrices,
        priceMatches,
        slugDerived
    };
}
