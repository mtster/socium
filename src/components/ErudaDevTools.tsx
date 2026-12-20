import { useEffect } from 'react';
// @ts-ignore
import eruda from 'eruda';

let erudaInitialized = false;

function mountEruda(showPanel = false) {
  if (typeof window === 'undefined') return;
  try {
    if (!erudaInitialized) {
      eruda.init({
        defaults: {
          displaySize: 50,
          theme: 'Dark',
        },
      });
      erudaInitialized = true;
    }
    if (showPanel && typeof eruda.show === 'function') {
      eruda.show();
    }
  } catch (err) {
    console.error('Failed to initialize eruda:', err);
  }
}

function unmountEruda() {
  try {
    if (erudaInitialized && eruda && typeof eruda.destroy === 'function') {
      eruda.destroy();
    }
  } catch (_) {}
  erudaInitialized = false;
}

export default function ErudaDevTools() {
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const urlParams = new URLSearchParams(window.location.search);
    const erudaParam = urlParams.get('eruda');

    if (erudaParam === 'true') {
      sessionStorage.setItem('eruda_active', 'true');
    } else if (erudaParam === 'false') {
      sessionStorage.removeItem('eruda_active');
    }

    if (sessionStorage.getItem('eruda_active') === 'true') {
      mountEruda(false);
    }

    const handleToggle = () => {
      const currentlyActive = sessionStorage.getItem('eruda_active') === 'true';
      if (currentlyActive) {
        sessionStorage.removeItem('eruda_active');
        unmountEruda();
      } else {
        sessionStorage.setItem('eruda_active', 'true');
        mountEruda(true);
      }
    };

    window.addEventListener('toggleEruda', handleToggle);

    return () => {
      window.removeEventListener('toggleEruda', handleToggle);
      unmountEruda();
    };
  }, []);

  return null;
}
