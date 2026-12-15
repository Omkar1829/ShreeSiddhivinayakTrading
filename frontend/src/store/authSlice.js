import { createSlice } from '@reduxjs/toolkit';
import { authStorage } from '../utils/authStorage';

const initialState = {
  accessToken: authStorage.getAccessToken() || null,
  refreshToken: authStorage.getRefreshToken() || null,
  user: authStorage.getUser(),
  isAuthenticated: !!authStorage.getAccessToken(),
  loading: false,
  error: null
};

const authSlice = createSlice({
  name: 'auth',
  initialState,
  reducers: {
    setCredentials: (state, action) => {
      const { accessToken, refreshToken, user } = action.payload;
      state.accessToken = accessToken;
      state.refreshToken = refreshToken;
      state.user = user;
      state.isAuthenticated = true;
      state.error = null;

      authStorage.save({ accessToken, refreshToken, user });
    },
    updateProfile: (state, action) => {
      state.user = { ...state.user, ...action.payload };
      authStorage.setUser(state.user);
    },
    clearCredentials: (state) => {
      state.accessToken = null;
      state.refreshToken = null;
      state.user = null;
      state.isAuthenticated = false;

      authStorage.clear();
    },
    setAuthLoading: (state, action) => {
      state.loading = action.payload;
    },
    setAuthError: (state, action) => {
      state.error = action.payload;
      state.loading = false;
    }
  }
});

export const { setCredentials, updateProfile, clearCredentials, setAuthLoading, setAuthError } = authSlice.actions;
export default authSlice.reducer;
