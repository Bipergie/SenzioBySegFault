import { useEffect, useRef, useState } from 'preact/hooks'
import { ChatApiError } from './chat-api.ts'
import type { ChatApi } from './chat-api.ts'

type SignedAvatar = { url: string; expires_at: string }

export function useAvatars(api: ChatApi | undefined, fileIds: (string | null | undefined)[]) {
  const [urls, setUrls] = useState<ReadonlyMap<string, SignedAvatar>>(() => new Map())
  const cache = useRef(new Map<string, SignedAvatar>())
  const ids = [...new Set(fileIds.filter((id) => typeof id === 'string'))].sort().join(',')

  useEffect(() => {
    cache.current.clear()
    setUrls(new Map())
  }, [api])

  useEffect(() => {
    if (!api || !ids) return
    const controller = new AbortController()
    const { signal } = controller
    const files = ids.split(',')
    const requested = new Set(files)
    for (const id of cache.current.keys()) if (!requested.has(id)) cache.current.delete(id)
    let timer: ReturnType<typeof setTimeout>

    async function refresh() {
      if (!api || signal.aborted) return
      const now = Date.now()
      const pending = files.filter((id) => !(Date.parse(cache.current.get(id)?.expires_at ?? '') > now + 30_000))
      let retry = pending.length > 50
      // Les remplissages et renouvellements restent sous la limite REST, même avec un grand annuaire.
      for (let index = 0; index < Math.min(pending.length, 50); index += 5) {
        await Promise.all(pending.slice(index, Math.min(index + 5, 50)).map(async (id) => {
          try {
            const result = await api.fileUrl(id, signal)
            if (!signal.aborted) cache.current.set(id, result)
          } catch (error) {
            if (signal.aborted) return
            if (error instanceof ChatApiError && error.status === 404) cache.current.delete(id)
            else retry = true
          }
        }))
        if (signal.aborted) return
        setUrls(new Map(cache.current))
      }
      const expires = [...cache.current.values()].map(({ expires_at }) => Date.parse(expires_at) - Date.now() - 30_000)
      const delay = Math.min(retry ? 60_000 : Infinity, ...expires.filter((value) => value > 0))
      if (Number.isFinite(delay)) timer = setTimeout(() => { void refresh() }, Math.max(1000, delay))
    }

    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [api, ids])

  return (id: string | null | undefined) => id ? urls.get(id)?.url ?? null : null
}
