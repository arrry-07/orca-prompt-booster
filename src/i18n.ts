// The interface follows Orca's language: Chinese when Orca is in Chinese, English otherwise.
// Both texts stand side by side where they are used; page/booster.js has its own copy of `t`.
let chinese = false

/** Takes a BCP-47 tag and says whether the interface language changed. */
export function setLocale(locale: string): boolean {
  const before = chinese
  chinese = /^zh\b/i.test(locale)
  return chinese !== before
}

export const isChinese = (): boolean => chinese

export const t = (zh: string, en: string): string => (chinese ? zh : en)
