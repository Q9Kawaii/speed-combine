import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppApi } from '../shared/types.js';
import { App } from './App.js';
import './styles.css';

declare global {
  interface Window {
    app: AppApi;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
