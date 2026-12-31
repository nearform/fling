import { SIGN_IN_LINK_PAGE } from '@fling/shared'
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { lazy, Suspense } from 'react'
import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom'
import { AdminLayout } from './components/AdminTabs'
import { EmbedSignedOut } from './components/EmbedSignedOut'
import { ImpersonationBanner } from './components/ImpersonationBanner'
import Layout from './components/Layout'
import { NotFound } from './components/NotFound'
import { Toasts } from './components/Toasts'
import { AppInstanceProvider } from './hooks/instance'
import { queryKeys, useMe } from './hooks/queries'
import {
  ADMIN_AUDIT_PATH,
  ADMIN_INVITATIONS_PATH,
  ADMIN_ROUTES_PATH,
  ADMIN_SETTINGS_PATH,
  ADMIN_USERS_PATH,
} from './lib/admin'
import { errorMessage, isUnauthorized } from './lib/api'
import { ADMIN_ARCHIVE_POLICY_PATH } from './lib/archive-policy'
import { ADMIN_DELETED_PATH } from './lib/deleted'
import { embedded } from './lib/embed'
import { ADMIN_MAIL_PATH, NOTIFICATION_SETTINGS_PATH } from './lib/notifications'
import { ADMIN_USAGE_PATH } from './lib/usage'
import AdminArchivePolicy from './pages/AdminArchivePolicy'
import AdminAudit from './pages/AdminAudit'
import AdminDeleted from './pages/AdminDeleted'
import AdminInvitations from './pages/AdminInvitations'
import AdminMail from './pages/AdminMail'
import AdminRoutes from './pages/AdminRoutes'
import AdminSettings from './pages/AdminSettings'
import AdminUsage from './pages/AdminUsage'
import AdminUsers from './pages/AdminUsers'
import ApiKeys from './pages/ApiKeys'
import Authorize from './pages/Authorize'
import GetStarted from './pages/GetStarted'
import Group from './pages/Group'
import Groups from './pages/Groups'
import Login from './pages/Login'
import Notifications from './pages/Notifications'
import PathPage from './pages/Path'
import Responses from './pages/Responses'
import Review from './pages/Review'
import SignInLink from './pages/SignInLink'
import Site, { SiteSettingsLink } from './pages/Site'
import Sites from './pages/Sites'

// The guide is a reader's whole bundle of pages: loaded when someone opens it.
const Guide = lazy(() => import('./pages/guide/Guide'))

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    // A session that expires mid-visit: any 401 drops the cached user, which shows Login.
    onError: error => {
      if (isUnauthorized(error)) queryClient.setQueryData(queryKeys.me, null)
    },
  }),
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => !isUnauthorized(error) && failureCount < 2,
      refetchOnWindowFocus: true,
    },
  },
})

/**
 * The signed-in shell. No session → Login; the user query failing outright → a retry card. `bare`:
 * signed in, without the app's navigation (review mode needs the whole window).
 */
function Authenticated({ bare = false }: { bare?: boolean }) {
  const me = useMe()
  if (me.isPending) {
    return (
      <div className="min-h-screen grid place-items-center app-canvas">
        <span
          className="loading loading-spinner loading-md text-muted"
          role="status"
          aria-label="Loading"
        />
      </div>
    )
  }
  if (me.isError) {
    return (
      <div className="min-h-screen grid place-items-center app-canvas p-4">
        <div className="surface-panel max-w-md text-center space-y-4">
          <p>{errorMessage(me.error)}</p>
          <button type="button" className="btn btn-sm" onClick={() => me.refetch()}>
            Try again
          </button>
        </div>
      </div>
    )
  }
  if (!me.data) return embedded ? <EmbedSignedOut /> : <Login />
  return (
    <>
      {bare ? (
        <Outlet />
      ) : (
        <Layout>
          <Outlet />
        </Layout>
      )}
      <ImpersonationBanner />
    </>
  )
}

/** Pages a guest has no use for (groups, connections, getting started): they go to their sites. */
function MembersOnly() {
  const { data: me } = useMe()
  return me?.guest ? <Navigate to="/" replace /> : <Outlet />
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AppInstanceProvider>
        <BrowserRouter>
          <Routes>
            <Route element={<Authenticated />}>
              <Route index element={<Sites />} />
              <Route path="sites/:name" element={<Site />} />
              <Route path="sites/:name/settings" element={<SiteSettingsLink />} />
              <Route path="sites/:name/responses" element={<Responses />} />
              <Route path="sites/:name/paths/:folder" element={<PathPage />} />
              <Route element={<MembersOnly />}>
                <Route path="groups" element={<Groups />} />
                <Route path="groups/:slug" element={<Group />} />
                <Route path="get-started" element={<GetStarted />} />
                <Route path="connections" element={<ApiKeys />} />
                <Route path="keys" element={<Navigate to="/connections" replace />} />
              </Route>
              <Route path={NOTIFICATION_SETTINGS_PATH.slice(1)} element={<Notifications />} />
              <Route element={<AdminLayout />}>
                <Route path="admin/users" element={<AdminUsers />} />
                <Route path={ADMIN_INVITATIONS_PATH.slice(1)} element={<AdminInvitations />} />
                <Route path={ADMIN_MAIL_PATH.slice(1)} element={<AdminMail />} />
                <Route path={ADMIN_USAGE_PATH.slice(1)} element={<AdminUsage />} />
                <Route path={ADMIN_ARCHIVE_POLICY_PATH.slice(1)} element={<AdminArchivePolicy />} />
                <Route path={ADMIN_DELETED_PATH.slice(1)} element={<AdminDeleted />} />
                <Route path={ADMIN_AUDIT_PATH.slice(1)} element={<AdminAudit />} />
                <Route path={ADMIN_ROUTES_PATH.slice(1)} element={<AdminRoutes />} />
                <Route path={ADMIN_SETTINGS_PATH.slice(1)} element={<AdminSettings />} />
              </Route>
              <Route path="admin" element={<Navigate to={ADMIN_USERS_PATH} replace />} />
            </Route>
            <Route element={<Authenticated bare />}>
              <Route path="review/:name" element={<Review />} />
              {/* the same, in another app's frame (lib/embed.ts) */}
              <Route path="embed/review/:name" element={<Review />} />
            </Route>
            {/* The user guide: readable signed out, in its own shell */}
            <Route
              path="guide/*"
              element={
                <Suspense fallback={<div className="min-h-screen app-canvas" />}>
                  <Guide />
                </Suspense>
              }
            />
            {/* OAuth consent: signed-in, but outside the app shell */}
            <Route path="authorize" element={<Authorize />} />
            <Route path="login" element={<Login />} />
            <Route path={SIGN_IN_LINK_PAGE.slice(1)} element={<SignInLink />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </BrowserRouter>
      </AppInstanceProvider>
      <Toasts />
    </QueryClientProvider>
  )
}
