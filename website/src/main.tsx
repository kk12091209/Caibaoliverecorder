import { installMobileBack } from './shared/mobile/back'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { App } from './app/App'
import './styles.css'
import './shared/ui/studio/pages.css'

const router = createBrowserRouter([{ path: '*', element: <App /> }])

const disposeMobileBack = installMobileBack(router)
if (import.meta.hot) import.meta.hot.dispose(disposeMobileBack)
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
