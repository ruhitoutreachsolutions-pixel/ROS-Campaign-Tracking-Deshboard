import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import UnsubscribePage from './components/UnsubscribePage.jsx'
import { WorkspaceProvider } from './context/WorkspaceContext'
import ErrorBoundary from './components/ErrorBoundary.jsx'

function isPublicUnsubscribeRoute() {
  if (typeof window === 'undefined') return false;
  const host = (window.location.hostname || '').toLowerCase();
  const path = (window.location.pathname || '').toLowerCase();
  const search = (window.location.search || '').toLowerCase();
  return (
    host.includes('unsub.crewlixhr.co.uk') ||
    host.startsWith('unsub.') ||
    path === '/unsubscribe' ||
    path === '/unsub' ||
    search.includes('unsub=') ||
    search.includes('action=unsubscribe')
  );
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      {isPublicUnsubscribeRoute() ? (
        <UnsubscribePage />
      ) : (
        <WorkspaceProvider>
          <App />
        </WorkspaceProvider>
      )}
    </ErrorBoundary>
  </StrictMode>,
)
