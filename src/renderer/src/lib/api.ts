import type { DbToolsApi } from '@shared/api'

declare global {
  interface Window {
    api: DbToolsApi
  }
}

export const api: DbToolsApi = window.api
