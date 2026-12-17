import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { BrandProvider } from './brand';
import { ToastProvider } from './ui';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <BrandProvider>
        <App />
      </BrandProvider>
    </ToastProvider>
  </StrictMode>,
);
