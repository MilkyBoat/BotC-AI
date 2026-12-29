export class WikiError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'WikiError'
    this.code = code
    this.details = details
  }
}

export const asWikiError = (error, fallbackCode = 'unexpected-error') => {
  if (error instanceof WikiError) return error
  return new WikiError(fallbackCode, error?.message || String(error))
}
