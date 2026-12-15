/**
 * Auth token storage.
 *
 * localStorage is shared by every tab of the same origin, so keeping an admin
 * login there makes every other tab (and the API calls it sends) use the admin
 * session. To keep admin and customer logins independent:
 *
 *  - Admin sessions live in sessionStorage  -> private to one tab.
 *  - Customer / rider sessions live in localStorage -> shared and persistent.
 *
 * A tab uses its own sessionStorage session if it has one, otherwise it falls
 * back to the shared localStorage session.
 */
const KEYS = ['accessToken', 'refreshToken', 'user'];

const isAdminUser = (user) => !!user && (user.isAdmin === true || user.role === 'ADMIN');

const parseUser = (raw) => {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const activeStore = () => (sessionStorage.getItem('accessToken') ? sessionStorage : localStorage);

// One-time migration: an admin session saved in localStorage by the old code
// would auto-login every new tab as admin. Move it into this tab's sessionStorage.
const migrateLegacyAdminSession = () => {
  try {
    if (sessionStorage.getItem('accessToken')) return;
    if (!isAdminUser(parseUser(localStorage.getItem('user')))) return;
    KEYS.forEach((key) => {
      const value = localStorage.getItem(key);
      if (value !== null) sessionStorage.setItem(key, value);
      localStorage.removeItem(key);
    });
  } catch {
    /* storage unavailable - ignore */
  }
};
migrateLegacyAdminSession();

export const authStorage = {
  getAccessToken: () => activeStore().getItem('accessToken'),
  getRefreshToken: () => activeStore().getItem('refreshToken'),
  getUser: () => parseUser(activeStore().getItem('user')),

  save({ accessToken, refreshToken, user }) {
    const admin = isAdminUser(user);
    // A non-admin login turns this tab into a customer tab: drop any tab-local admin session.
    if (!admin) KEYS.forEach((key) => sessionStorage.removeItem(key));
    const target = admin ? sessionStorage : localStorage;
    target.setItem('accessToken', accessToken);
    target.setItem('refreshToken', refreshToken);
    target.setItem('user', JSON.stringify(user));
  },

  setUser(user) {
    activeStore().setItem('user', JSON.stringify(user));
  },

  // Clears only this tab's active session; other tabs' sessions are left alone.
  clear() {
    const store = activeStore();
    KEYS.forEach((key) => store.removeItem(key));
  }
};
