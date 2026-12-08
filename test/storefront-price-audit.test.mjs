import assert from 'node:assert/strict';
import test from 'node:test';

import {
    auditRenderedPrice,
    extractRenderedPrices,
    isSlugDerivedPrice,
    renderedPriceMatchesCatalog
} from '../src/sales/storefront-price-audit.mjs';

test('extracts dollar amounts rendered on a page', () => {
    const text = 'Price: $19.00. Discounted $9.50. No currency here.';
    assert.deepEqual(extractRenderedPrices(text), [19, 9.5]);
});

test('returns an empty list when no dollar amount is rendered', () => {
    assert.deepEqual(extractRenderedPrices('no prices here'), []);
    assert.deepEqual(extractRenderedPrices(null), []);
});

test('detects slug-derived pricing from the fpn token', () => {
    assert.equal(isSlugDerivedPrice('var price = 19 + fpn/10000;'), true);
    assert.equal(isSlugDerivedPrice('amount = 19 + fp / 10000'), true);
});

test('does not flag a page that uses an explicit catalog price', () => {
    assert.equal(isSlugDerivedPrice('Price: $19.00 (catalog)'), false);
});

test('matches the catalog price when it is rendered', () => {
    assert.equal(renderedPriceMatchesCatalog('Course price $19.00', 1900), true);
    assert.equal(renderedPriceMatchesCatalog('Course price $9.99', 1900), false);
});

test('auditRenderedPrice reports a slug-derived mismatch', () => {
    const report = auditRenderedPrice({ text: 'var x = 19 + fpn/10000;', catalogPriceCents: 1900 });
    assert.equal(report.catalogPrice, 19);
    assert.equal(report.slugDerived, true);
    assert.equal(report.priceMatches, false);
});

test('auditRenderedPrice reports a matching explicit price', () => {
    const report = auditRenderedPrice({ text: 'Buy for $19.00', catalogPriceCents: 1900 });
    assert.equal(report.catalogPrice, 19);
    assert.equal(report.slugDerived, false);
    assert.equal(report.priceMatches, true);
    assert.deepEqual(report.renderedPrices, [19]);
});

test('auditRenderedPrice handles a missing catalog price', () => {
    const report = auditRenderedPrice({ text: 'Buy for $19.00', catalogPriceCents: null });
    assert.equal(report.catalogPrice, null);
    assert.equal(report.priceMatches, false);
});