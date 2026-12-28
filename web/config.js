/**
 * Sift client-side runtime configuration.
 *
 * Sift has no backend mail server: all Gmail OAuth 2.0 tokens and REST calls
 * happen directly between your browser and Google's APIs.
 *
 * To enable one-click "Continue with Google" for everyone on your GitHub Pages
 * deployment, paste your Google Cloud OAuth 2.0 Web Client ID below (safe to
 * commit — Web Client IDs are public identifiers gated by Authorized JavaScript
 * Origins such as https://gerard.space).
 */
export const SIFT_CONFIG = {
  DEFAULT_GMAIL_CLIENT_ID: '368093756456-kb1r90dul2n2gv9i5v5jmcetk1qu36e3.apps.googleusercontent.com',
  REPO_URL: 'https://github.com/casassg/sift',
  PAGES_ORIGIN: 'https://gerard.space',
  PAGES_URL: 'https://gerard.space/sift/',
};
