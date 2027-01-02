const modulePath = typeof window === 'undefined' ? '../../src/core/i18n.mjs' : './src/core/i18n.mjs';
const runtime = await import(modulePath);

export const { t, i18nTable, getLang, setLang, initI18n, mountLangButtons, onLangChange } = runtime;
