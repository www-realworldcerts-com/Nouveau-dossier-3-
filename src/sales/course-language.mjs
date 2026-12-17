/**
 * Course language detection.
 *
 * The same stop-word scores are used for a catalog course (title and
 * description) and for an authored content file. A course and its paid guide
 * must be in the same language.
 */

export const LANGUAGE_DICTIONARIES = {
    en: /\b(the|and|of|to|is|for|with|you|your|this|that|course|learn|exam|prepare)\b/gi,
    fr: /\b(le|la|les|des|du|un|une|et|pour|vous|votre|cours|avec|dans|sur|ce|cette|qui|que|sont|être|apprendre|préparer|examen|au|aux|par|plus)\b/gi,
    es: /\b(el|la|los|las|un|una|y|para|usted|su|curso|con|en|del|que|por|aprender|preparar|examen|este|esta|como|certificación|más)\b/gi,
    tr: /\b(ve|bir|ile|için|bu|kurs|sınav|olarak|daha)\b/gi
};

export function languageScores(text) {
    const plain = String(text ?? '').replace(/<[^>]+>/g, ' ');
    const scores = {};
    for (const [lang, pattern] of Object.entries(LANGUAGE_DICTIONARIES)) {
        scores[lang] = (plain.match(pattern) || []).length;
    }
    if (/[ñ¿¡]/i.test(plain)) scores.es += 15;
    if (/[àâçéèêëîïôùûüœ]/i.test(plain)) scores.fr += 10;
    if (/[şğıİ]/i.test(plain)) scores.tr += 15;
    return scores;
}

/** Pick the most likely language from plain or HTML text. Defaults to English. */
export function detectTextLanguage(text) {
    const scores = languageScores(text);
    let best = 'en';
    for (const lang of Object.keys(LANGUAGE_DICTIONARIES)) {
        if (lang !== 'en' && scores[lang] > scores[best] && scores[lang] > 8) best = lang;
    }
    return best;
}

/** Detect the language of a course from its title and description. */
export function detectCourseLanguage(course) {
    const text = `${course?.title || ''} ${course?.description || ''}`;
    return detectTextLanguage(text);
}
