import { useEffect, useRef, useState } from 'react'
import {
  DraftConflict,
  DraftInputError,
  isScriptKey,
  legacyDraftKey,
  listDrafts,
  openDraft,
  removeDraft,
  writeDraft,
  type DraftEntry,
} from '../model/local-drafts'
import type { Draft } from '../model/teleprompter'

type Session = { entry: DraftEntry; draft: Draft; owned: boolean }

// All tabs serialize updates and deletes. Without Web Locks a restored draft is
// forked on first edit, so two editors still never write to the same record.
function locked(key: string, edit: () => void) {
  if (navigator.locks) return navigator.locks.request(key, edit)
  edit()
}

const saveError = (problem: unknown) =>
  problem instanceof DraftInputError
    ? problem.message
    : '本次修改未保存，请检查浏览器存储空间或导出台本。'
const readError = '无法读取本地草稿，请检查浏览器存储权限。'

export function useLocalScript(draft: Draft) {
  const [entries, setEntries] = useState<DraftEntry[]>([])
  const [active, setActive] = useState<Session | null>(null)
  const [error, setError] = useState('')
  const current = useRef<Session | null>(null)

  function refresh() {
    try {
      setEntries(listDrafts(localStorage))
    } catch {
      setError(readError)
    }
  }
  function detach(message = '') {
    current.current = null
    setActive(null)
    setError(message)
  }
  function attach(entry: DraftEntry, draft: Draft, owned: boolean) {
    const next = { entry, draft, owned }
    current.current = next
    setActive(next)
    setError('')
    refresh()
  }
  useEffect(() => {
    function sync() {
      try {
        const entry = current.current?.entry
        if (entry && localStorage.getItem(entry.key) !== entry.raw)
          detach(new DraftConflict().message)
        refresh()
      } catch {
        detach(readError)
      }
    }
    function onStorage(event: StorageEvent) {
      if (!event.key || isScriptKey(event.key)) sync()
    }
    sync()
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', sync)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pageshow', sync)
    }
  }, [])
  useEffect(() => {
    const session = current.current
    if (!session || session.draft === draft) return
    let canceled = false
    async function store(active: Session) {
      try {
        await locked(active.entry.key, () => {
          if (canceled || active !== current.current) return
          if (!active.owned && !navigator.locks) {
            if (localStorage.getItem(active.entry.key) !== active.entry.raw)
              throw new DraftConflict()
            attach(writeDraft(localStorage, draft), draft, true)
          } else attach(writeDraft(localStorage, draft, active.entry), draft, true)
        })
      } catch (problem) {
        if (canceled || current.current !== active) return
        if (problem instanceof DraftConflict) detach(problem.message)
        else {
          setError(saveError(problem))
        }
      }
    }
    void store(session)
    return () => {
      canceled = true
    }
  }, [draft])

  function saveAs(next: Draft) {
    try {
      attach(writeDraft(localStorage, next), next, true)
      return true
    } catch (problem) {
      setError(saveError(problem))
      return false
    }
  }
  function restore(entry: DraftEntry) {
    try {
      const next = openDraft(localStorage, entry)
      attach(entry, next, false)
      return next
    } catch (problem) {
      setError(
        problem instanceof DraftConflict
          ? '草稿已更新，请重新选择。'
          : '无法恢复这份草稿，其他草稿仍可使用。',
      )
      refresh()
    }
  }
  async function remove(entry: DraftEntry) {
    try {
      await locked(entry.key, () => removeDraft(localStorage, entry))
      if (current.current?.entry.key === entry.key) detach()
      setError('')
    } catch (problem) {
      setError(
        problem instanceof DraftConflict
          ? '草稿已更新，未删除，请重新确认。'
          : '无法删除这份草稿，请检查浏览器存储权限。',
      )
    }
    refresh()
  }
  return {
    entries,
    saved: active?.draft === draft,
    error,
    saveAs,
    restore,
    remove,
    detach,
    active: active?.entry,
    forksOnEdit:
      active && !active.owned && (!navigator.locks || active.entry.key === legacyDraftKey),
  }
}
export type LocalScript = ReturnType<typeof useLocalScript>
