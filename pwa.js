/*
 * PWA registration and install-button behavior.
 * This file is intentionally separate from the game logic.
 */
(() => {
  const installButton = document.getElementById('install-app-button');
  let deferredInstallPrompt = null;

  // Service workers require HTTPS, except on localhost during development.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', async () => {
      try {
        const registration = await navigator.serviceWorker.register('./service-worker.js');
        console.info('[MeshStrike] Service worker registered.', registration.scope);
      } catch (error) {
        console.warn('[MeshStrike] Service worker registration failed.', error);
      }
    });
  }

  // Chromium browsers provide an install prompt that can be saved and shown
  // after the user presses our Install button.
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installButton.hidden = false;
  });

  installButton?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    installButton.hidden = true;
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (installButton) installButton.hidden = true;
    console.info('[MeshStrike] App installed.');
  });
})();
