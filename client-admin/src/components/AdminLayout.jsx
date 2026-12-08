import LangSwitcher from './LangSwitcher.jsx';

const TABS = ['dashboard', 'bookings', 'clients', 'comeback', 'categories', 'services', 'availability', 'profile'];
const TAB_LABEL_KEY = {
  dashboard: 'navDashboard',
  bookings: 'navBookings',
  clients: 'navClients',
  comeback: 'navComeBack',
  categories: 'navCategories',
  services: 'navServices',
  availability: 'navAvailability',
  profile: 'navProfile',
};

export default function AdminLayout({ T, lang, setLang, tab, setTab, onLogout, children }) {
  return (
    <div className="admin-shell">
      <div style={{ borderBottom: '1px solid var(--line)', background: 'var(--white)' }}>
        <div
          className="admin-content"
          style={{ padding: '16px var(--gutter)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
        >
          <h2 style={{ fontSize: 18, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {T.appName}
          </h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
            <LangSwitcher lang={lang} setLang={setLang} />
            <button onClick={onLogout} className="btn-outline">
              {T.logout}
            </button>
          </div>
        </div>
      </div>

      {/* The tabs stay in reach on long screens (dashboard, home page) instead
          of scrolling away; content passes underneath the frosted bar. */}
      <div className="tab-bar">
        <div className="admin-content" style={{ padding: '0 max(0px, calc(var(--gutter) - 16px))', display: 'flex', gap: 4, overflowX: 'auto' }}>
          {TABS.map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                padding: '14px 16px',
                fontSize: 14,
                fontWeight: 600,
                color: tab === t ? 'var(--sage)' : 'var(--muted)',
                borderBottom: tab === t ? '2px solid var(--sage)' : '2px solid transparent',
                whiteSpace: 'nowrap',
              }}
            >
              {T[TAB_LABEL_KEY[t]]}
            </button>
          ))}
        </div>
      </div>

      <div className="admin-content">{children}</div>
    </div>
  );
}
