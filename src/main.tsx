import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

(window as unknown as { gm_authFailure?: () => void }).gm_authFailure = () => {
  window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
};
const origConsoleError = console.error;
console.error = (...args: unknown[]) => {
  origConsoleError.apply(console, args);
  const msg = args.map((a) => String(a)).join(' ');
  if (
    msg.includes('OverQuotaMapError') ||
    msg.includes('QuotaExceededError')
  ) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
};

registerSW({
  immediate: true,
  onNeedRefresh() {
    // Wait silently until next cold app launch rather than force-reloading mid-session
  },
  onRegisteredSW(_swUrl, registration) {
    if (registration && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      void registration.update().catch(() => {});
    }
  },
});

createRoot(document.getElementById('root')!).render(<App />);

