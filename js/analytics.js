// Google Analytics 4 with Consent Mode v2.
// Loaded as a classic (non-module) script in <head> so consent defaults are set before gtag.js runs.
(function () {
  const GA_ID = 'G-JC4N5DKJZN';
  const STORAGE_KEY = 'kokraf-analytics-consent';

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }
  window.gtag = gtag;

  gtag('consent', 'default', {
    analytics_storage: 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied'
  });

  let stored = null;
  try { stored = localStorage.getItem(STORAGE_KEY); } catch (e) { /* storage blocked */ }

  if (stored === 'granted') {
    gtag('consent', 'update', { analytics_storage: 'granted' });
  }

  gtag('js', new Date());
  gtag('config', GA_ID);

  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
  document.head.appendChild(script);

  function setConsent(value) {
    try { localStorage.setItem(STORAGE_KEY, value); } catch (e) { /* storage blocked */ }
    gtag('consent', 'update', { analytics_storage: value });
  }

  function showBanner() {
    const banner = document.createElement('div');
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Analytics consent');
    banner.style.cssText = [
      'position:fixed', 'left:16px', 'bottom:16px', 'z-index:100000',
      'max-width:340px', 'padding:12px 14px', 'border-radius:8px',
      'background:#1e1e1e', 'color:#ddd', 'border:1px solid #3a3a3a',
      'box-shadow:0 4px 16px rgba(0,0,0,0.4)',
      'font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif'
    ].join(';');

    const text = document.createElement('p');
    text.style.margin = '0 0 10px';
    text.textContent = 'Kokraf uses Google Analytics cookies to understand how the site is used. Allow analytics?';

    const buttons = document.createElement('div');
    buttons.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';

    function makeButton(label, primary, value) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = [
        'padding:5px 12px', 'border-radius:5px', 'cursor:pointer', 'font:inherit',
        primary ? 'background:#3d7bfd;color:#fff;border:1px solid #3d7bfd'
                : 'background:transparent;color:#ddd;border:1px solid #555'
      ].join(';');
      btn.addEventListener('click', () => {
        setConsent(value);
        if (value === 'denied') deleteAnalyticsCookies();
        banner.remove();
      });
      return btn;
    }

    buttons.append(makeButton('Decline', false, 'denied'), makeButton('Accept', true, 'granted'));
    banner.append(text, buttons);
    document.body.appendChild(banner);
  }

  function deleteAnalyticsCookies() {
    const host = location.hostname;
    const domains = ['', host, '.' + host, '.' + host.split('.').slice(-2).join('.')];
    document.cookie.split(';').forEach((cookie) => {
      const name = cookie.split('=')[0].trim();
      if (name === '_ga' || name.startsWith('_ga_')) {
        domains.forEach((domain) => {
          document.cookie = name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' +
            (domain ? '; domain=' + domain : '');
        });
      }
    });
  }

  // Lets the privacy policy page reopen the consent prompt.
  window.kokrafAnalytics = {
    changeConsent() {
      try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* storage blocked */ }
      gtag('consent', 'update', { analytics_storage: 'denied' });
      deleteAnalyticsCookies();
      const existing = document.querySelector('[aria-label="Analytics consent"]');
      if (!existing) showBanner();
    }
  };

  if (stored !== 'granted' && stored !== 'denied') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', showBanner);
    } else {
      showBanner();
    }
  }
})();
