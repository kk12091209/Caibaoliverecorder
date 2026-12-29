import { useEffect } from 'react'
import { useBlocker } from 'react-router-dom'

// Same-URL history entries represent layers, not a departure from this tool.
export function useTransferGuard(active: boolean) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      active &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search ||
        currentLocation.hash !== nextLocation.hash),
  )
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    if (window.confirm('文件还在准备中，离开可能中断当前任务。确定离开吗？')) blocker.proceed()
    else blocker.reset()
  }, [blocker])
}
