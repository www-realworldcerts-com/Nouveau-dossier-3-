import { loadCourseCatalog } from '../../sales/course-catalog.mjs';
import { isCourseSellable } from '../../sales/course-content.mjs';

/**
 * The product list used by offer generation. It is derived from the canonical
 * course catalog and the sellable list, so an offer can only name a course the
 * checkout accepts, at the price the checkout charges, on the canonical /buy
 * route. A separate hardcoded list drifts from the catalog and sends buyers to
 * unknown products.
 */

export const CHECKOUT_ORIGIN = 'https://www.realworldcerts.com';

export function checkoutUrlFor(slug) {
    return `${CHECKOUT_ORIGIN}/buy?product_id=${encodeURIComponent(slug)}`;
}

export function loadSellableProducts({ catalog } = {}) {
    const source = catalog ?? loadCourseCatalog();
    return source.courses
        .filter(course => isCourseSellable(course.slug))
        .map(course => ({
            id: course.slug,
            title: course.title,
            price: course.price_cents / 100,
            category: course.category,
            url: checkoutUrlFor(course.slug),
            description: course.description
        }));
}

export const REAL_WORLD_CERTS_CATALOG = loadSellableProducts();

export function getProductById(id) {
    return REAL_WORLD_CERTS_CATALOG.find(p => p.id === id);
}

export function getRandomProduct() {
    return REAL_WORLD_CERTS_CATALOG[Math.floor(Math.random() * REAL_WORLD_CERTS_CATALOG.length)];
}
